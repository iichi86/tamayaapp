import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import type { StoreInfo } from '../../shared/contracts.js';
import type { PushTestCategory, RegisterPushDevice } from '../../shared/commerce.js';
import { PostgresDatabase } from '../src/production/database.js';
import { PostgresCommerceDatabase } from '../src/production/commerceDatabase.js';
import type { ProductionIdentity, ProductionMutation } from '../src/production/types.js';

// Only an explicitly supplied disposable database is used. No provider sends or
// live accounts, customer devices, or production resources are involved.
const databaseUrl = process.env.TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite('PostgreSQL own-device notification tests', () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 8 });
  const independent = new Pool({ connectionString: databaseUrl, max: 8 });
  let clock = new Date('2026-12-07T03:00:00.000Z');
  const membership = new PostgresDatabase(pool, { now: () => clock });
  const db = new PostgresCommerceDatabase(pool, { now: () => clock });
  const other = new PostgresCommerceDatabase(independent, { now: () => clock });
  const mutation = (actor: ProductionIdentity, fingerprint = 'push-test', key = randomUUID()): ProductionMutation => ({ actor, fingerprint, idempotencyKey: key });
  const identity = (uid: string, projectId: string): ProductionIdentity => ({ uid, projectId, emailVerified: true, authTime: clock.getTime() / 1000 });
  beforeAll(async () => { await membership.migrate(); }, 30_000);
  afterAll(async () => { await pool.end(); await independent.end(); });

  async function fixture() {
    clock = new Date('2026-12-07T03:00:00.000Z');
    const id = 'push-test-' + randomUUID().slice(0, 12), projectId = 'demo-' + id;
    const store: StoreInfo = {
      id, name: '架空の通知検証店', area: '検証用', address: null, phone: null, hours: null, informationSource: null,
      products: [{ id: 'test', name: '検証用商品' }], operator: { name: '検証用', phone: '000', email: null },
      reward: { version: 'test-only-1', stampsRequired: 5, validityDays: 90, dailyLimit: 1, timeZone: 'Asia/Tokyo', minimumPurchaseYen: 500, redemptionMinimumPurchaseYen: 0,
        benefit: { kind: 'item', label: '検証用特典' }, eligibleProducts: ['検証用商品'], combinationRule: '検証用', operationsEnabled: true },
      legal: { termsVersion: 'test-terms-1', privacyVersion: 'test-privacy-1', termsText: 'テスト', privacyText: 'テスト', supportText: 'テスト', privacyUrl: null, supportUrl: null },
    };
    const owner = identity('owner-' + id, projectId), customer = identity('member-' + id, projectId);
    const second = identity('second-' + id, projectId), staffOnly = identity('staff-only-' + id, projectId);
    await membership.upsertStore(store, projectId);
    await membership.bootstrapOwner(id, owner.uid);
    const input = { nickname: '架空会員', acceptedTermsVersion: store.legal.termsVersion, acceptedPrivacyVersion: store.legal.privacyVersion };
    await membership.register(id, customer, input);
    await membership.register(id, second, { ...input, nickname: '別の架空会員' });
    // Model a legacy/memberless staff binding. The current promotion UI correctly
    // requires membership, while notification authorization must still support
    // existing staff identities that have no customer record.
    await pool.query('INSERT INTO tamaya.staff(store_id,uid,role,active) VALUES($1,$2,\'staff\',true)', [id, staffOnly.uid]);
    return { id, projectId, owner, customer, second, staffOnly };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  async function device(f: Fixture, actor = f.customer, preferences: Partial<RegisterPushDevice> = {}) {
    const input: RegisterPushDevice = {
      installationId: randomUUID(), token: 'ExpoPushToken[synthetic-' + randomUUID() + ']', platform: 'ios',
      bookingUpdates: true, marketing: true, ...preferences,
    };
    await db.registerPushDevice(f.id, input, mutation(actor, 'register-device'));
    return input;
  }
  const scoped = (f: Fixture) => new PostgresCommerceDatabase(pool, { now: () => clock, storeId: f.id });
  async function claim(f: Fixture) {
    clock = new Date(clock.getTime() + 10_000);
    return scoped(f).claimPushJobs(100, 30);
  }

  it.each(['booking', 'marketing'] as const)('queues %s for precisely one selected installation, never all devices or members', async category => {
    const f = await fixture(), target = await device(f), ownSecond = await device(f);
    const foreign = await device(f, f.second), staff = await device(f, f.staffOnly);
    const result = await db.queuePushTest(f.id, target.installationId, category, mutation(f.customer));
    expect(result).toEqual({ id: expect.any(String), category, state: 'pending', errorCode: null, createdAt: clock.toISOString(), updatedAt: clock.toISOString() });
    expect(await scoped(f).claimPushJobs(100, 30)).toEqual([]);
    clock = new Date(clock.getTime() + 9_999);
    expect(await scoped(f).claimPushJobs(100, 30)).toEqual([]);
    expect(await db.getPushTest(f.id, result.id, f.customer)).toEqual(result);
    clock = new Date(clock.getTime() + 1);
    const jobs = await scoped(f).claimPushJobs(100, 30);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ id: result.id, token: target.token,
      data: { type: 'test', storeId: f.id, eventId: 'push-test:' + result.id, category } });
    const serialized = JSON.stringify(jobs);
    for (const excluded of [ownSecond.token, foreign.token, staff.token, f.customer.uid, f.second.uid, '架空会員']) expect(serialized).not.toContain(excluded);
    expect((await pool.query('SELECT 1 FROM tamaya.notices WHERE store_id=$1', [f.id])).rowCount).toBe(0);
    expect((await membership.getMe(f.id, f.customer)).member?.stamps).toBe(0);
  });

  it('supports a verified active staff account without requiring a customer membership', async () => {
    const f = await fixture(), target = await device(f, f.staffOnly);
    expect((await membership.getMe(f.id, f.staffOnly)).member).toBeNull();
    const result = await db.queuePushTest(f.id, target.installationId, 'booking', mutation(f.staffOnly));
    expect((await pool.query('SELECT audience FROM tamaya.push_deliveries WHERE id=$1', [result.id])).rows[0].audience).toBe('staff');
    expect(await db.getPushTest(f.id, result.id, f.staffOnly)).toEqual(result);
    await membership.setStaff(f.id, f.staffOnly.uid, 'staff', false, mutation(f.owner, 'revoke-test-staff'));
    await expect(db.queuePushTest(f.id, target.installationId, 'booking', mutation(f.staffOnly))).rejects.toMatchObject({ code: 'MEMBER_NOT_FOUND' });
    await expect(db.getPushTest(f.id, result.id, f.staffOnly)).rejects.toMatchObject({ code: 'MEMBER_NOT_FOUND' });
    expect(await claim(f)).toEqual([]);
    expect((await pool.query('SELECT state,error_code FROM tamaya.push_deliveries WHERE id=$1', [result.id])).rows[0]).toEqual({ state: 'failed', error_code: 'recipient_inactive' });
  });

  it('rejects unverified, wrong-project, unregistered, and pending-deletion actors for both creation and status', async () => {
    const f = await fixture(), target = await device(f);
    const result = await db.queuePushTest(f.id, target.installationId, 'booking', mutation(f.customer));
    for (const actor of [{ ...f.customer, emailVerified: false }, { ...f.customer, projectId: 'another-project' }, identity('not-registered', f.projectId)]) {
      await expect(db.queuePushTest(f.id, target.installationId, 'booking', mutation(actor))).rejects.toBeDefined();
      await expect(db.getPushTest(f.id, result.id, actor)).rejects.toBeDefined();
    }
    await membership.requestDeletion(f.id, f.customer);
    await expect(db.queuePushTest(f.id, target.installationId, 'booking', mutation(f.customer))).rejects.toMatchObject({ code: 'ACCOUNT_DELETING' });
    await expect(db.getPushTest(f.id, result.id, f.customer)).rejects.toMatchObject({ code: 'ACCOUNT_DELETING' });
    expect(await claim(f)).toEqual([]);
    const job = (await membership.pendingDeletions(f.projectId))[0];
    await membership.completeDeletion(job.id);
    expect((await pool.query('SELECT 1 FROM tamaya.push_deliveries WHERE id=$1', [result.id])).rowCount).toBe(0);
  });

  it('hides another user/store test and refuses unknown or foreign installations', async () => {
    const f = await fixture(), elsewhere = await fixture(), target = await device(f), foreign = await device(f, f.second), foreignStore = await device(elsewhere);
    const result = await db.queuePushTest(f.id, target.installationId, 'booking', mutation(f.customer));
    await expect(db.getPushTest(f.id, result.id, f.second)).rejects.toMatchObject({ code: 'PUSH_TEST_NOT_FOUND', statusCode: 404 });
    await expect(db.getPushTest(elsewhere.id, result.id, elsewhere.customer)).rejects.toMatchObject({ code: 'PUSH_TEST_NOT_FOUND', statusCode: 404 });
    await expect(db.getPushTest(f.id, result.id, elsewhere.customer)).rejects.toMatchObject({ statusCode: 401 });
    for (const installationId of [foreign.installationId, foreignStore.installationId, randomUUID()]) {
      await expect(db.queuePushTest(f.id, installationId, 'booking', mutation(f.customer))).rejects.toMatchObject({ code: 'PUSH_DEVICE_NOT_REGISTERED' });
    }
    expect((await pool.query('SELECT 1 FROM tamaya.push_deliveries WHERE store_id=$1', [f.id])).rowCount).toBe(1);
  });

  it('requires category opt-in at creation, replay, and background dispatch', async () => {
    const f = await fixture(), target = await device(f, f.customer, { marketing: false });
    await expect(db.queuePushTest(f.id, target.installationId, 'marketing', mutation(f.customer))).rejects.toMatchObject({ code: 'PUSH_TEST_OPT_IN_REQUIRED' });
    const request = mutation(f.customer), result = await db.queuePushTest(f.id, target.installationId, 'booking', request);
    await db.registerPushDevice(f.id, { ...target, bookingUpdates: false }, mutation(f.customer, 'disable-booking'));
    await expect(db.queuePushTest(f.id, target.installationId, 'booking', request)).rejects.toMatchObject({ code: 'PUSH_TEST_OPT_IN_REQUIRED' });
    expect(await claim(f)).toEqual([]);
    expect(await db.getPushTest(f.id, result.id, f.customer)).toMatchObject({ state: 'failed', errorCode: 'recipient_inactive' });
  });

  it('does not expose or replay a test after its installation changes accounts', async () => {
    const f = await fixture(), target = await device(f), request = mutation(f.customer);
    const result = await db.queuePushTest(f.id, target.installationId, 'booking', request);
    await db.registerPushDevice(f.id, target, mutation(f.second, 'device-switched-account'));
    await expect(db.getPushTest(f.id, result.id, f.customer)).rejects.toMatchObject({ code: 'PUSH_TEST_NOT_FOUND' });
    await expect(db.getPushTest(f.id, result.id, f.second)).rejects.toMatchObject({ code: 'PUSH_TEST_NOT_FOUND' });
    await expect(db.queuePushTest(f.id, target.installationId, 'booking', request)).rejects.toMatchObject({ code: 'PUSH_DEVICE_NOT_REGISTERED' });
    expect(await claim(f)).toEqual([]);
  });

  it('concurrent replay creates one delivery and stores only a scoped reference in idempotency', async () => {
    const f = await fixture(), target = await device(f), request = mutation(f.customer, 'one-test');
    const attempts = await Promise.all([
      db.queuePushTest(f.id, target.installationId, 'booking', request),
      other.queuePushTest(f.id, target.installationId, 'booking', request),
    ]);
    expect(attempts[0]).toEqual(attempts[1]);
    expect((await pool.query('SELECT 1 FROM tamaya.push_deliveries WHERE store_id=$1', [f.id])).rowCount).toBe(1);
    expect((await pool.query('SELECT response FROM tamaya.idempotency WHERE store_id=$1 AND actor_uid=$2 AND key=$3', [f.id, f.customer.uid, request.idempotencyKey])).rows[0].response)
      .toEqual({ kind: 'push_test', pushTestId: attempts[0].id, installationId: target.installationId, category: 'booking' });
    await expect(db.queuePushTest(f.id, target.installationId, 'marketing', { ...request, fingerprint: 'changed-category' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const second = await device(f);
    await expect(db.queuePushTest(f.id, second.installationId, 'booking', request)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('serializes per-actor rate limits across categories and installations, allowing only three sends each minute', async () => {
    const f = await fixture(), first = await device(f), second = await device(f);
    const attempts = await Promise.allSettled(Array.from({ length: 8 }, (_, i) =>
      (i % 2 ? db : other).queuePushTest(f.id, i % 2 ? first.installationId : second.installationId, i % 3 ? 'booking' : 'marketing', mutation(f.customer, 'rate-' + i))));
    expect(attempts.filter(row => row.status === 'fulfilled')).toHaveLength(3);
    const rejected = attempts.filter(row => row.status === 'rejected');
    expect(rejected).toHaveLength(5);
    for (const result of rejected) expect(result).toMatchObject({ reason: { code: 'PUSH_TEST_RATE_LIMITED', statusCode: 429 } });
    clock = new Date(clock.getTime() + 60_001);
    await expect(db.queuePushTest(f.id, first.installationId, 'marketing', mutation(f.customer))).resolves.toMatchObject({ state: 'pending' });
  });

  it('returns minimal status metadata and whitelisted errors without exposing provider/device contents', async () => {
    const f = await fixture(), target = await device(f);
    const result = await db.queuePushTest(f.id, target.installationId, 'booking', mutation(f.customer));
    const [job] = await claim(f);
    expect(await db.getPushTest(f.id, result.id, f.customer)).toMatchObject({ state: 'leased' });
    await db.markPushAccepted(result.id, job.leaseId, { ticketId: 'private-provider-ticket', checkAfter: new Date(clock.getTime() + 15_000) });
    const accepted = await db.getPushTest(f.id, result.id, f.customer);
    expect(accepted).toMatchObject({ state: 'accepted' });
    expect(Object.keys(accepted).sort()).toEqual(['category', 'createdAt', 'errorCode', 'id', 'state', 'updatedAt']);
    expect(accepted).not.toHaveProperty('deviceReceived');
    clock = new Date(clock.getTime() + 15_001);
    const [receipt] = await claim(f);
    await db.completePushJob(receipt.id, receipt.leaseId);
    expect(await db.getPushTest(f.id, result.id, f.customer)).toMatchObject({ state: 'delivered', errorCode: null });
    await pool.query("UPDATE tamaya.push_deliveries SET state='failed',error_code=$2 WHERE id=$1", [result.id, 'sensitive-provider-contents@example.invalid']);
    expect(await db.getPushTest(f.id, result.id, f.customer)).toMatchObject({ errorCode: 'PUSH_DELIVERY_ERROR' });
    await pool.query('UPDATE tamaya.push_deliveries SET error_code=$2 WHERE id=$1', [result.id, 'EXPO_INVALIDCREDENTIALS']);
    const failure = await db.getPushTest(f.id, result.id, f.customer);
    expect(failure).toMatchObject({ errorCode: 'EXPO_INVALIDCREDENTIALS' });
    const serialized = JSON.stringify(failure);
    for (const secret of [target.token, target.installationId, f.customer.uid, 'private-provider-ticket', 'sensitive-provider-contents']) expect(serialized).not.toContain(secret);
  });

  it('rejects invalid identifiers, unsupported categories, and missing idempotency before creating a job', async () => {
    const f = await fixture(), target = await device(f);
    await expect(db.queuePushTest(f.id, 'not-a-uuid', 'booking', mutation(f.customer))).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(db.queuePushTest(f.id, target.installationId, 'broadcast' as PushTestCategory, mutation(f.customer))).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    await expect(db.queuePushTest(f.id, target.installationId, 'booking', { ...mutation(f.customer), idempotencyKey: 'short' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REQUIRED' });
    await expect(db.getPushTest(f.id, 'not-a-uuid', f.customer)).rejects.toMatchObject({ code: 'PUSH_TEST_NOT_FOUND' });
    expect((await pool.query('SELECT 1 FROM tamaya.push_deliveries WHERE store_id=$1', [f.id])).rowCount).toBe(0);
  });
});
