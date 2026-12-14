import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import type { StoreInfo } from '../../shared/contracts.js';
import type { RegisterPushDevice } from '../../shared/commerce.js';
import { PostgresDatabase } from '../src/production/database.js';
import { PostgresCommerceDatabase } from '../src/production/commerceDatabase.js';
import { createProductionApp } from '../src/production/app.js';
import type { ProductionIdentity, ProductionMutation } from '../src/production/types.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
suite('store announcements (disposable PostgreSQL, no provider sends)', () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 8 });
  const independent = new Pool({ connectionString: databaseUrl, max: 4 });
  let clock = new Date('2026-12-14T03:00:00Z');
  const membership = new PostgresDatabase(pool, { now: () => clock });
  const db = new PostgresCommerceDatabase(pool, { now: () => clock });
  const other = new PostgresCommerceDatabase(independent, { now: () => clock });
  const mutation = (actor: ProductionIdentity, fingerprint = 'notice-operation', key = randomUUID()): ProductionMutation => ({ actor, fingerprint, idempotencyKey: key });
  beforeAll(async () => { await membership.migrate(); }, 30_000);
  afterAll(async () => { await pool.end(); await independent.end(); });
  async function fixture() {
    clock = new Date('2026-12-14T03:00:00Z');
    const id = 'notice-' + randomUUID().slice(0, 12), projectId = 'demo-' + id;
    const identity = (kind: string): ProductionIdentity => ({ uid: kind + '-' + id, projectId, emailVerified: true, authTime: clock.getTime() / 1000 });
    const owner = identity('owner'), customer = identity('member'), second = identity('second');
    const store: StoreInfo = { id, name: '架空のお知らせ検証店', area: '検証用', address: null, phone: null, hours: null, informationSource: null,
      products: [], operator: { name: '検証用', phone: '000', email: null },
      reward: { version: 'test-only-1', stampsRequired: 5, validityDays: 90, dailyLimit: 1, timeZone: 'Asia/Tokyo', minimumPurchaseYen: 500, redemptionMinimumPurchaseYen: 0,
        benefit: { kind: 'item', label: '検証用特典' }, eligibleProducts: ['検証用商品'], combinationRule: '検証用', operationsEnabled: true },
      legal: { termsVersion: 'test-terms-1', privacyVersion: 'test-privacy-1', termsText: 'テスト', privacyText: 'テスト', supportText: 'テスト', privacyUrl: null, supportUrl: null } };
    await membership.upsertStore(store, projectId); await membership.bootstrapOwner(id, owner.uid);
    const input = { nickname: '架空会員', acceptedTermsVersion: store.legal.termsVersion, acceptedPrivacyVersion: store.legal.privacyVersion };
    await membership.register(id, customer, input); await membership.register(id, second, { ...input, nickname: '別の架空会員' });
    return { id, projectId, owner, customer, second };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  async function device(f: Fixture, actor = f.customer, preferences: Partial<RegisterPushDevice> = {}) {
    const input: RegisterPushDevice = { installationId: randomUUID(), token: 'ExpoPushToken[synthetic-' + randomUUID() + ']', platform: 'ios', bookingUpdates: true, marketing: true, ...preferences };
    await db.registerPushDevice(f.id, input, mutation(actor)); return input;
  }
  const jobs = (f: Fixture) => new PostgresCommerceDatabase(pool, { storeId: f.id, now: () => clock }).claimPushJobs(100, 30);
  const input = { title: '営業日のお知らせ', body: 'お'.repeat(1000) };

  it('atomically publishes a full public notice and queues only separately opted-in active members', async () => {
    const f = await fixture(), foreign = await fixture();
    const a = await device(f, f.customer, { notices: true }); await device(f, f.customer, { notices: true });
    await device(f, f.second); await device(f, f.owner, { notices: true }); await device(foreign, foreign.customer, { notices: true });
    const result = await db.saveNoticeAndNotify(f.id, input, mutation(f.owner));
    expect(result).toMatchObject({ ...input, version: 1, push: { queued: true, recipients: 1 } });
    expect((await membership.listNotices(f.id))[0]).toMatchObject({ id: result.id, body: input.body, version: 1 });
    const queued = await jobs(f); expect(queued).toHaveLength(2);
    expect(queued.find(job => job.token === a.token)).toMatchObject({ title: input.title, body: 'お'.repeat(200),
      data: { type: 'notice', storeId: f.id, noticeId: result.id, noticeVersion: '1', eventId: `notice:${result.id}:1` } });
    expect(JSON.stringify(queued.map(job => job.data))).not.toContain(f.customer.uid);
  });

  it('retries across independent connections once and does not notify an unchanged revision again', async () => {
    const f = await fixture(); await device(f, f.customer, { notices: true });
    const operation = mutation(f.owner);
    const [first, retry] = await Promise.all([db.saveNoticeAndNotify(f.id, input, operation), other.saveNoticeAndNotify(f.id, input, operation)]);
    expect(retry).toEqual(first); expect(await membership.listNotices(f.id)).toHaveLength(1);
    const repeated = await db.saveNoticeAndNotify(f.id, { ...input, id: first.id, expectedVersion: 1 }, mutation(f.owner));
    expect(repeated).toMatchObject({ version: 1, push: { queued: false, recipients: 0, alreadyNotified: true } });
    expect((await pool.query('SELECT 1 FROM tamaya.push_deliveries WHERE store_id=$1', [f.id])).rowCount).toBe(1);
    const edited = await db.saveNoticeAndNotify(f.id, { ...input, id: first.id, expectedVersion: 1, body: '更新したお知らせです。' }, mutation(f.owner));
    expect(edited).toMatchObject({ version: 2, push: { queued: true, recipients: 1 } });
    await expect(db.saveNoticeAndNotify(f.id, { ...input, id: first.id, expectedVersion: 1 }, mutation(f.owner))).rejects.toMatchObject({ code: 'NOTICE_CHANGED', statusCode: 409 });
    expect((await pool.query('SELECT 1 FROM tamaya.push_deliveries WHERE store_id=$1', [f.id])).rowCount).toBe(2);
  });

  it('keeps old notice CRUD quiet, bumps revisions, and protects a newer edit', async () => {
    const f = await fixture(); await device(f, f.customer, { notices: true });
    const first = await membership.saveNotice(f.id, input, mutation(f.owner));
    const second = await membership.saveNotice(f.id, { ...input, id: first.id, expectedVersion: 1, body: '修正版' }, mutation(f.owner));
    expect(second.version).toBe(2);
    await expect(membership.saveNotice(f.id, { ...input, id: first.id, expectedVersion: 1 }, mutation(f.owner))).rejects.toMatchObject({ code: 'NOTICE_CHANGED' });
    expect((await membership.listNotices(f.id))[0].body).toBe('修正版'); expect(await jobs(f)).toEqual([]);
  });

  it('rolls back both public content and receipt when inserting the notification outbox fails', async () => {
    const f = await fixture(); await device(f, f.customer, { notices: true });
    const name = 'notice_fault_' + randomUUID().replaceAll('-', '');
    await pool.query(`CREATE FUNCTION tamaya.${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.store_id='${f.id}' THEN RAISE EXCEPTION 'synthetic outbox failure'; END IF; RETURN NEW; END $$`);
    await pool.query(`CREATE TRIGGER ${name} BEFORE INSERT ON tamaya.push_deliveries FOR EACH ROW EXECUTE FUNCTION tamaya.${name}()`);
    const operation = mutation(f.owner);
    try {
      await expect(db.saveNoticeAndNotify(f.id, input, operation)).rejects.toThrow('synthetic outbox failure');
      expect(await membership.listNotices(f.id)).toEqual([]);
      expect((await pool.query('SELECT 1 FROM tamaya.idempotency WHERE store_id=$1 AND key=$2', [f.id, operation.idempotencyKey])).rowCount).toBe(0);
    } finally { await pool.query(`DROP TRIGGER ${name} ON tamaya.push_deliveries`); await pool.query(`DROP FUNCTION tamaya.${name}()`); }
    expect((await db.saveNoticeAndNotify(f.id, input, operation)).push?.queued).toBe(true);
  });

  it('requires current verified staff authority and never changes another store', async () => {
    const f = await fixture(), foreign = await fixture();
    for (const actor of [f.customer, { ...f.owner, emailVerified: false }, foreign.owner]) {
      await expect(db.saveNoticeAndNotify(f.id, input, mutation(actor))).rejects.toMatchObject({ statusCode: actor === foreign.owner ? 401 : 403 });
    }
    const first = await db.saveNoticeAndNotify(foreign.id, input, mutation(foreign.owner));
    await expect(db.saveNoticeAndNotify(f.id, { ...input, id: first.id, expectedVersion: 1 }, mutation(f.owner))).rejects.toMatchObject({ code: 'NOTICE_NOT_FOUND' });
    await pool.query('UPDATE tamaya.staff SET active=false WHERE store_id=$1 AND uid=$2', [f.id, f.owner.uid]);
    await expect(db.saveNoticeAndNotify(f.id, input, mutation(f.owner))).rejects.toMatchObject({ statusCode: 403 });
    expect(await membership.listNotices(f.id)).toEqual([]);
  });

  it('rechecks opt-out and discards deleted or edited public revisions before provider acceptance', async () => {
    const f = await fixture(), target = await device(f, f.customer, { notices: true });
    await db.saveNoticeAndNotify(f.id, input, mutation(f.owner));
    await db.registerPushDevice(f.id, { ...target, notices: false }, mutation(f.customer));
    expect(await jobs(f)).toEqual([]);
    expect((await pool.query('SELECT error_code FROM tamaya.push_deliveries WHERE store_id=$1', [f.id])).rows[0].error_code).toBe('recipient_inactive');
    await db.registerPushDevice(f.id, { ...target, notices: true }, mutation(f.customer));
    const edited = await db.saveNoticeAndNotify(f.id, input, mutation(f.owner));
    const removed = await db.saveNoticeAndNotify(f.id, input, mutation(f.owner));
    await membership.saveNotice(f.id, { ...input, id: edited.id, expectedVersion: 1, body: '変更後' }, mutation(f.owner));
    await membership.deleteNotice(f.id, removed.id, mutation(f.owner));
    expect(await jobs(f)).toEqual([]);
    expect((await pool.query("SELECT count(*)::int AS count FROM tamaya.push_deliveries WHERE store_id=$1 AND error_code='notice_changed'", [f.id])).rows[0].count).toBe(2);
  });

  it('supports the notices-only own-device test and requires its independent opt-in', async () => {
    const f = await fixture(), target = await device(f, f.customer, { bookingUpdates: false, marketing: false });
    await expect(db.queuePushTest(f.id, target.installationId, 'notices', mutation(f.customer))).rejects.toMatchObject({ code: 'PUSH_TEST_OPT_IN_REQUIRED' });
    await db.registerPushDevice(f.id, { ...target, bookingUpdates: false, marketing: false, notices: true }, mutation(f.customer));
    const test = await db.queuePushTest(f.id, target.installationId, 'notices', mutation(f.customer));
    expect(test.category).toBe('notices'); expect(await jobs(f)).toEqual([]);
    clock = new Date(clock.getTime() + 10_000); expect((await jobs(f))[0]).toMatchObject({ token: target.token, data: { type: 'test', category: 'notices' } });
    expect(await membership.listNotices(f.id)).toEqual([]);
  });

  it('keeps legacy CRUD, registration, booking and marketing jobs working without migration9 columns', async () => {
    const f = await fixture(); const target = await device(f);
    await pool.query('DELETE FROM tamaya.schema_migrations WHERE version=9');
    await pool.query('ALTER TABLE tamaya.push_devices RENAME COLUMN notices TO hidden_notices_test');
    try {
      expect(await db.noticePushSchemaReady()).toBe(false);
      await expect(db.saveNoticeAndNotify(f.id, input, mutation(f.owner))).rejects.toMatchObject({ code: 'NOTICE_PUSH_NOT_READY' });
      expect(await membership.listNotices(f.id)).toEqual([]);
      const saved = await membership.saveNotice(f.id, input, mutation(f.owner)); expect(saved).not.toHaveProperty('version');
      await db.registerPushDevice(f.id, target, mutation(f.customer));
      await expect(db.registerPushDevice(f.id, { ...target, notices: true }, mutation(f.customer))).rejects.toMatchObject({ code: 'NOTICE_PUSH_NOT_READY' });
      await db.queuePushTest(f.id, target.installationId, 'booking', mutation(f.customer));
      await db.announceTimeSale(f.id, { title: '従来のセール', body: 'テスト' }, mutation(f.owner));
      clock = new Date(clock.getTime() + 10_000); expect(await jobs(f)).toHaveLength(2);
      await db.disablePushDevice(target.token);
    } finally {
      await pool.query('ALTER TABLE tamaya.push_devices RENAME COLUMN hidden_notices_test TO notices');
      await pool.query('INSERT INTO tamaya.schema_migrations(version) VALUES(9) ON CONFLICT DO NOTHING');
    }
  });

  it('enforces HTTP opt-in publication readiness before saving and returns a real queued result', async () => {
    const f = await fixture(); await device(f, f.customer, { notices: true });
    const verifier = { verify: async (token: string) => token === f.owner.uid ? f.owner : f.customer, deleteUser: async () => {}, verifyStaffUid: async () => {} };
    for (const enabled of [false, true]) {
      const app = await createProductionApp({ db: membership, verifier, projectId: f.projectId, storeId: f.id, qrSecret: 'synthetic-calendar-and-notice-qr-secret-long', commerce: { db, pushEnabled: enabled, onQueued: () => { throw new Error('synthetic wake failure'); } } });
      try {
        const result = await app.inject({ method: 'POST', url: `/v1/stores/${f.id}/staff/notices`, headers: { authorization: 'Bearer ' + f.owner.uid, 'idempotency-key': randomUUID() }, payload: { ...input, notify: true } });
        expect(result.statusCode).toBe(enabled ? 200 : 503);
        if (enabled) expect(result.json()).toMatchObject({ version: 1, push: { queued: true, recipients: 1 } });
        else { expect(result.json().error.code).toBe('NOTICE_PUSH_NOT_READY'); expect(await membership.listNotices(f.id)).toEqual([]); }
        expect((await app.inject('/health')).json().features).toMatchObject({ noticePushVersion: 1, noticePushReady: enabled, calendarVersion: 1, calendarReady: true });
      } finally { await app.close(); }
    }
    expect((await pool.query('SELECT 1 FROM tamaya.push_deliveries WHERE store_id=$1', [f.id])).rowCount).toBe(1);
  });
});
