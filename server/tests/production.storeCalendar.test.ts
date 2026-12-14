import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import type { StoreInfo } from '../../shared/contracts.js';
import type { SaveStoreCalendarDay } from '../../shared/storeCalendar.js';
import { PostgresDatabase } from '../src/production/database.js';
import { PostgresCommerceDatabase } from '../src/production/commerceDatabase.js';
import { calendarSchemaReady, readStoreCalendarMonth, saveStoreCalendarDayInTransaction } from '../src/production/storeCalendarDatabase.js';
import type { ProductionIdentity, ProductionMutation } from '../src/production/types.js';

// Only an explicitly configured disposable PostgreSQL instance is contacted.
const databaseUrl = process.env.TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite('PostgreSQL store business calendar (public reads and authorized atomic staff edits)', () => {
  const admin = new Pool({ connectionString: databaseUrl, max: 5 });
  const independent = new Pool({ connectionString: databaseUrl, max: 4 });
  let clock = new Date('2026-12-14T01:00:00.000Z');
  const db = new PostgresDatabase(admin, { now: () => clock });
  const other = new PostgresDatabase(independent, { now: () => clock });
  beforeAll(async () => {
    await admin.query("DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF; IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF; END $$");
    await db.migrate();
  }, 30_000);
  afterAll(async () => { await admin.end(); await independent.end(); });
  const mutation = (actor: ProductionIdentity, fingerprint: string, key = randomUUID()): ProductionMutation => ({ actor, fingerprint, idempotencyKey: key });
  const identity = (uid: string, projectId: string): ProductionIdentity => ({ uid, projectId, emailVerified: true, authTime: clock.getTime() / 1000 });

  async function fixture(withRegular = true) {
    clock = new Date('2026-12-14T01:00:00.000Z');
    const id = `calendar-${randomUUID().slice(0, 12)}`, projectId = `demo-${id}`;
    const store: StoreInfo = {
      id, name: '営業日カレンダー検証店', area: '検証', address: null, phone: null,
      hours: null, informationSource: null,
      ...(withRegular ? { businessHours: { opensAt: '10:00', closesAt: '19:00', closedWeekdays: [1] } } : {}),
      products: [], operator: { name: '検証用', phone: '000', email: null },
      reward: { version: 'test-stamp-1', stampsRequired: 5, validityDays: 90, dailyLimit: 1, timeZone: 'Asia/Tokyo', minimumPurchaseYen: 500, redemptionMinimumPurchaseYen: 0,
        benefit: { kind: 'item', label: '検証用特典' }, eligibleProducts: ['検証用商品'], combinationRule: '既存条件どおり', operationsEnabled: true },
      legal: { termsVersion: 'test-terms', privacyVersion: 'test-privacy', termsText: 'テスト', privacyText: 'テスト', supportText: 'テスト', privacyUrl: null, supportUrl: null },
    };
    const owner = identity(`owner-${id}`, projectId), staff = identity(`staff-${id}`, projectId), customer = identity(`customer-${id}`, projectId);
    await db.upsertStore(store, projectId); await db.bootstrapOwner(id, owner.uid);
    await db.register(id, staff, { nickname: '架空のスタッフ', acceptedTermsVersion: store.legal.termsVersion, acceptedPrivacyVersion: store.legal.privacyVersion });
    await db.setStaff(id, staff.uid, 'staff', true, mutation(owner, 'fixture-staff'));
    await db.register(id, customer, { nickname: '架空の会員', acceptedTermsVersion: store.legal.termsVersion, acceptedPrivacyVersion: store.legal.privacyVersion });
    return { id, projectId, store, owner, staff, customer };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const closed = (version = 0, note = '臨時休業'): SaveStoreCalendarDay => ({ expectedVersion: version, status: 'closed', note });
  const open = (version = 0, note = '短縮営業'): SaveStoreCalendarDay => ({ expectedVersion: version, status: 'open', opensAt: '11:00', closesAt: '16:00', note });
  const initial = (version: number): SaveStoreCalendarDay => ({ expectedVersion: version, status: 'default', opensAt: null, closesAt: null, note: '' });
  const day = async (f: Fixture, date: string) => (await db.getCalendarMonth(f.id, date.slice(0, 7))).days.find(row => row.date === date)!;

  it('reads the approved regular schedule publicly without inventing a schedule for an unconfigured store', async () => {
    const f = await fixture();
    expect(await db.calendarReady()).toBe(true);
    const month = await db.getCalendarMonth(f.id, '2026-12');
    expect(month).toMatchObject({ ready: true, month: '2026-12', timeZone: 'Asia/Tokyo', regular: f.store.businessHours });
    expect(month.days).toHaveLength(31);
    expect(month.days.find(row => row.date === '2026-12-14')).toMatchObject({ status: 'closed', source: 'regular', opensAt: null, closesAt: null, version: 0, updatedAt: null });
    expect(month.days.find(row => row.date === '2026-12-15')).toMatchObject({ status: 'open', source: 'regular', opensAt: '10:00', closesAt: '19:00', version: 0 });
    expect(month.days.every(row => !('uid' in row) && !('actorUid' in row))).toBe(true);
    const unknown = await fixture(false), blank = await db.getCalendarMonth(unknown.id, '2026-12');
    expect(blank.regular).toBeNull(); expect(blank.days.every(row => row.status === 'unknown' && row.opensAt === null && row.closesAt === null)).toBe(true);
    await expect(db.saveCalendarDay(unknown.id, '2026-12-15', { expectedVersion: 0, status: 'open', note: '' }, mutation(unknown.staff, 'missing-hours')))
      .rejects.toMatchObject({ code: 'INVALID_CALENDAR_HOURS', statusCode: 400 });
    await expect(db.saveCalendarDay(unknown.id, '2026-12-15', open(), mutation(unknown.staff, 'explicit-unknown-hours'))).resolves.toMatchObject({ status: 'open', opensAt: '11:00' });
  });

  it('saves closures and temporary opening hours, then restores regular hours with a retained version', async () => {
    const f = await fixture();
    const special = await db.saveCalendarDay(f.id, '2026-12-14', open(), mutation(f.staff, 'special-monday'));
    expect(special).toMatchObject({ status: 'open', source: 'override', opensAt: '11:00', closesAt: '16:00', note: '短縮営業', version: 1, updatedAt: clock.toISOString() });
    expect(await day(f, '2026-12-14')).toEqual(special);
    const closure = await db.saveCalendarDay(f.id, '2026-12-15', closed(), mutation(f.owner, 'closed-tuesday'));
    expect(closure).toMatchObject({ status: 'closed', source: 'override', opensAt: null, closesAt: null, version: 1 });
    const restored = await db.saveCalendarDay(f.id, '2026-12-15', initial(1), mutation(f.staff, 'restore-tuesday'));
    expect(restored).toMatchObject({ status: 'open', source: 'regular', opensAt: '10:00', closesAt: '19:00', note: '', version: 2 });
    const stored = (await admin.query('SELECT status,note,version,opens_at,closes_at FROM tamaya.calendar_day_overrides WHERE store_id=$1 AND date=$2', [f.id, '2026-12-15'])).rows[0];
    expect(stored).toEqual({ status: 'default', note: '', version: 2, opens_at: null, closes_at: null });
    await expect(db.saveCalendarDay(f.id, '2026-12-15', closed(0), mutation(f.staff, 'stale-before-creation'))).rejects.toMatchObject({ code: 'CALENDAR_CHANGED', statusCode: 409 });
    expect(await day(f, '2026-12-15')).toEqual(restored);
    const unchanged = await db.saveCalendarDay(f.id, '2026-12-15', initial(2), mutation(f.staff, 'unchanged-default'));
    expect(unchanged).toEqual(restored);
  });

  it('inherits regular hours only when both override times are omitted', async () => {
    const f = await fixture();
    await expect(db.saveCalendarDay(f.id, '2026-12-14', { expectedVersion: 0, status: 'open', note: '臨時営業' }, mutation(f.staff, 'inherit-hours')))
      .resolves.toMatchObject({ status: 'open', opensAt: '10:00', closesAt: '19:00', source: 'override' });
    await expect(db.saveCalendarDay(f.id, '2026-12-15', { expectedVersion: 0, status: 'open', opensAt: '11:00', note: '' }, mutation(f.staff, 'missing-one-time')))
      .rejects.toMatchObject({ code: 'INVALID_CALENDAR_HOURS', statusCode: 400 });
  });

  it('requires a current verified staff role and rechecks it before returning an idempotent receipt', async () => {
    const f = await fixture(), input = closed(), request = mutation(f.staff, 'authorized-write');
    for (const actor of [f.customer, { ...f.staff, projectId: 'other-project' }, { ...f.staff, emailVerified: false }, identity('not-a-staff-member', f.projectId)]) {
      await expect(db.saveCalendarDay(f.id, '2026-12-15', input, mutation(actor, 'wrong-calendar-actor'))).rejects.toBeDefined();
    }
    expect((await day(f, '2026-12-15')).version).toBe(0);
    await db.saveCalendarDay(f.id, '2026-12-15', input, request);
    await db.setStaff(f.id, f.staff.uid, 'staff', false, mutation(f.owner, 'revoke-calendar-staff'));
    await expect(db.saveCalendarDay(f.id, '2026-12-15', input, request)).rejects.toMatchObject({ code: 'FORBIDDEN', statusCode: 403 });
    expect((await day(f, '2026-12-15')).version).toBe(1);
  });

  it('blocks a pending account deletion even for an otherwise active staff role', async () => {
    const f = await fixture(), id = randomUUID();
    await admin.query('INSERT INTO tamaya.deletion_jobs(id,firebase_project_id,uid) VALUES($1,$2,$3)', [id, f.projectId, f.staff.uid]);
    try {
      await expect(db.saveCalendarDay(f.id, '2026-12-15', closed(), mutation(f.staff, 'deleting-staff'))).rejects.toMatchObject({ code: 'ACCOUNT_DELETING', statusCode: 410 });
      expect((await day(f, '2026-12-15')).version).toBe(0);
    } finally { await admin.query('DELETE FROM tamaya.deletion_jobs WHERE id=$1', [id]); }
  });

  it('serializes equal retries across independent pools without creating a second version or receipt', async () => {
    const f = await fixture(), request = mutation(f.staff, 'same-operation');
    const values = await Promise.all([db.saveCalendarDay(f.id, '2026-12-15', closed(), request), other.saveCalendarDay(f.id, '2026-12-15', closed(), request)]);
    expect(values[0]).toEqual(values[1]); expect(values[0].version).toBe(1);
    expect((await admin.query('SELECT count(*)::int AS count FROM tamaya.calendar_day_overrides WHERE store_id=$1', [f.id])).rows[0].count).toBe(1);
    expect((await admin.query('SELECT count(*)::int AS count FROM tamaya.idempotency WHERE store_id=$1 AND actor_uid=$2 AND key=$3', [f.id, f.staff.uid, request.idempotencyKey])).rows[0].count).toBe(1);
    await expect(other.saveCalendarDay(f.id, '2026-12-16', closed(), { ...request, fingerprint: 'another-date' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', statusCode: 409 });
    expect((await day(f, '2026-12-16')).version).toBe(0);
  });

  it('allows only one stale editor to create or revise the same day', async () => {
    const f = await fixture();
    const values = await Promise.allSettled([
      db.saveCalendarDay(f.id, '2026-12-15', closed(), mutation(f.staff, 'editor-one')),
      other.saveCalendarDay(f.id, '2026-12-15', open(), mutation(f.staff, 'editor-two')),
    ]);
    expect(values.filter(value => value.status === 'fulfilled')).toHaveLength(1);
    expect(values.find(value => value.status === 'rejected')).toMatchObject({ reason: { code: 'CALENDAR_CHANGED', statusCode: 409 } });
    const current = await day(f, '2026-12-15'); expect(current.version).toBe(1);
    await expect(db.saveCalendarDay(f.id, '2026-12-15', closed(0), mutation(f.staff, 'stale-revision'))).rejects.toMatchObject({ code: 'CALENDAR_CHANGED' });
    expect(await day(f, '2026-12-15')).toEqual(current);
  });

  it('isolates every calendar by store and keeps staff changes across store reinitialization', async () => {
    const first = await fixture(), second = await fixture();
    await db.saveCalendarDay(first.id, '2026-12-15', closed(), mutation(first.staff, 'first-store-day'));
    expect((await day(second, '2026-12-15')).status).toBe('open');
    await expect(db.saveCalendarDay(first.id, '2026-12-16', closed(), mutation(second.staff, 'other-store-actor'))).rejects.toMatchObject({ statusCode: 401 });
    await db.upsertStore(first.store, first.projectId);
    expect((await other.getCalendarMonth(first.id, '2026-12')).days.find(row => row.date === '2026-12-15')).toMatchObject({ status: 'closed', source: 'override', version: 1 });
    await expect(db.getCalendarMonth('missing-calendar-store', '2026-12')).rejects.toMatchObject({ code: 'STORE_NOT_FOUND', statusCode: 404 });
  });

  it('validates real dates, hours, fields and the current JST month range before changing a row', async () => {
    const f = await fixture();
    for (const date of ['2026-02-29', '2026-12-32', '2026-13-01', '2026-1-01', '2026-12-15T00:00:00Z', '2025-11-30', '2029-01-01']) {
      await expect(db.saveCalendarDay(f.id, date, closed(), mutation(f.staff, 'invalid-calendar-date'))).rejects.toMatchObject({ statusCode: 400 });
    }
    const invalid = [
      { ...closed(), expectedVersion: -1 }, { ...closed(), expectedVersion: 0.5 }, { ...closed(), expectedVersion: Number.NaN },
      { ...closed(), status: 'invalid' }, { ...closed(), note: '日'.repeat(201) }, { ...closed(), note: '不正\u0000文字' }, { ...closed(), note: '改行\n文字' },
      { ...closed(), opensAt: '10:00' }, { ...initial(0), note: '残してはいけないメモ' },
      { ...open(), opensAt: '9:00' }, { ...open(), closesAt: '24:00' }, { ...open(), closesAt: '11:00' },
      { ...open(), opensAt: '17:00', closesAt: '16:00' }, { ...open(), opensAt: null },
    ];
    for (const input of invalid) await expect(db.saveCalendarDay(f.id, '2026-12-15', input as SaveStoreCalendarDay, mutation(f.staff, 'invalid-calendar-fields'))).rejects.toMatchObject({ statusCode: 400 });
    expect((await day(f, '2026-12-15')).version).toBe(0);
    for (const month of ['2026-00', '2026-13', '2026-1', '2026-12-01', '2025-11', '2029-01']) {
      await expect(db.getCalendarMonth(f.id, month)).rejects.toMatchObject({ statusCode: 400 });
    }
    expect((await db.getCalendarMonth(f.id, '2025-12')).days).toHaveLength(31);
    expect((await db.getCalendarMonth(f.id, '2028-12')).days).toHaveLength(31);
  });

  it('uses JST at year boundaries and the actual month length in leap years', async () => {
    const f = await fixture();
    expect((await db.getCalendarMonth(f.id, '2027-02')).days).toHaveLength(28);
    expect((await db.getCalendarMonth(f.id, '2028-02')).days).toHaveLength(29);
    await expect(db.saveCalendarDay(f.id, '2028-02-29', closed(), mutation(f.staff, 'leap-day'))).resolves.toMatchObject({ date: '2028-02-29', status: 'closed' });
    clock = new Date('2026-12-31T14:59:59.999Z');
    await expect(db.getCalendarMonth(f.id, '2025-12')).resolves.toHaveProperty('month', '2025-12');
    clock = new Date('2026-12-31T15:00:00.000Z');
    await expect(db.getCalendarMonth(f.id, '2025-12')).rejects.toMatchObject({ code: 'CALENDAR_MONTH_OUT_OF_RANGE' });
    await expect(db.getCalendarMonth(f.id, '2029-01')).resolves.toHaveProperty('month', '2029-01');
  });

  it('remains informational and does not change an existing pickup when a day becomes closed', async () => {
    const f = await fixture(), commerce = new PostgresCommerceDatabase(admin, { now: () => clock, storeId: f.id });
    const offer = await commerce.saveOffer(f.id, { name: '架空の商品', description: '', priceYen: 300, published: true }, mutation(f.staff, 'calendar-test-offer'));
    const booking = await commerce.requestReservation(f.id, { offerId: offer.id, expectedOfferVersion: offer.version, quantity: 1, desiredPickupAt: '2026-12-15T03:00:00.000Z', note: '', customerName: '架空の確認者', customerPhone: '09000000000' }, mutation(f.customer, 'calendar-test-booking'));
    await db.saveCalendarDay(f.id, '2026-12-15', closed(), mutation(f.staff, 'close-after-booking'));
    const current = (await commerce.listReservations(f.id, f.customer)).find(row => row.id === booking.id);
    expect(current).toEqual(booking);
    expect((await admin.query('SELECT count(*)::int AS count FROM tamaya.push_deliveries WHERE store_id=$1', [f.id])).rows[0].count).toBe(0);
  });

  it('handles an old migration marker or an absent table without querying unavailable columns', async () => {
    const f = await fixture(), connection = await admin.connect();
    try {
      await connection.query('BEGIN'); await connection.query('DELETE FROM tamaya.schema_migrations WHERE version=9');
      expect(await calendarSchemaReady(connection)).toBe(false);
      expect(await readStoreCalendarMonth(connection, f.store, '2026-12', clock)).toEqual({ ready: false, month: '2026-12', timeZone: 'Asia/Tokyo', regular: f.store.businessHours, days: [] });
      await expect(saveStoreCalendarDayInTransaction(connection, f.store, '2026-12-15', closed(), clock)).rejects.toMatchObject({ code: 'CALENDAR_NOT_READY', statusCode: 503 });
      await connection.query('ROLLBACK');
      await connection.query('BEGIN'); await connection.query('ALTER TABLE tamaya.calendar_day_overrides RENAME TO calendar_temporarily_unavailable');
      expect(await calendarSchemaReady(connection)).toBe(false);
      expect((await readStoreCalendarMonth(connection, f.store, '2026-12', clock)).days).toEqual([]);
      await expect(saveStoreCalendarDayInTransaction(connection, f.store, '2026-12-15', closed(), clock)).rejects.toMatchObject({ code: 'CALENDAR_NOT_READY' });
    } finally { await connection.query('ROLLBACK'); connection.release(); }
  });

  it('keeps the calendar table behind forced RLS and denies direct anonymous or end-user access', async () => {
    const f = await fixture();
    await db.saveCalendarDay(f.id, '2026-12-15', closed(), mutation(f.staff, 'rls-calendar-day'));
    const table = (await admin.query("SELECT relrowsecurity,relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='tamaya' AND c.relname='calendar_day_overrides'")).rows[0];
    expect(table).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    for (const role of ['anon', 'authenticated']) {
      const connection = await admin.connect();
      try {
        await connection.query('BEGIN'); await connection.query(`SET LOCAL ROLE ${role}`);
        await expect(connection.query('SELECT * FROM tamaya.calendar_day_overrides WHERE store_id=$1', [f.id])).rejects.toMatchObject({ code: '42501' });
      } finally { await connection.query('ROLLBACK'); connection.release(); }
    }
  });
});
