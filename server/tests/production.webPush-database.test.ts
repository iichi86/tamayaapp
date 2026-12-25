import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import type { StoreInfo } from '../../shared/contracts.js';
import type { RegisterPushDevice, WebPushSubscription } from '../../shared/commerce.js';
import { PostgresDatabase } from '../src/production/database.js';
import { PostgresCommerceDatabase } from '../src/production/commerceDatabase.js';
import type { ProductionIdentity, ProductionMutation } from '../src/production/types.js';

const url = process.env.TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
suite('PostgreSQL standard browser subscriptions reuse existing authorization and delivery outbox', () => {
  const pool = new Pool({ connectionString: url, max: 8 }), independent = new Pool({ connectionString: url, max: 5 });
  let now = new Date('2026-12-25T03:00:00.000Z');
  const membership = new PostgresDatabase(pool, { now: () => now });
  const scoped = (storeId: string) => new PostgresCommerceDatabase(pool, { storeId, now: () => now });
  const operation = (actor: ProductionIdentity, fingerprint = randomUUID()): ProductionMutation => ({ actor, fingerprint, idempotencyKey: randomUUID() });
  beforeAll(async () => { await membership.migrate(); }, 30_000);
  afterAll(async () => { await pool.end(); await independent.end(); });
  async function fixture() {
    now = new Date('2026-12-25T03:00:00.000Z');
    const id = 'webpush-' + randomUUID().slice(0, 12), projectId = 'demo-' + id;
    const store: StoreInfo = { id, name: '架空のブラウザ通知検証店', area: 'テスト', address: null, phone: null, hours: null, informationSource: null,
      products: [{ id: 'test', name: '架空商品' }], operator: { name: '検証用', phone: '000', email: null },
      reward: { version: 'test', stampsRequired: 5, validityDays: 90, dailyLimit: 1, timeZone: 'Asia/Tokyo', minimumPurchaseYen: 500, redemptionMinimumPurchaseYen: 0,
        benefit: { kind: 'item', label: '架空の特典' }, eligibleProducts: ['架空商品'], combinationRule: '検証用', operationsEnabled: true },
      legal: { termsVersion: 'test', privacyVersion: 'test', termsText: '検証', privacyText: '検証', supportText: '検証', privacyUrl: null, supportUrl: null } };
    const identity = (name: string): ProductionIdentity => ({ uid: name + '-' + id, projectId, emailVerified: true, authTime: now.getTime() / 1000 });
    const owner = identity('owner'), customer = identity('member'), second = identity('other');
    await membership.upsertStore(store, projectId); await membership.bootstrapOwner(id, owner.uid);
    for (const actor of [customer, second]) await membership.register(id, actor, { nickname: '架空会員', acceptedTermsVersion: 'test', acceptedPrivacyVersion: 'test' });
    return { id, store, projectId, owner, customer, second, db: scoped(id) };
  }
  function registration(): Extract<RegisterPushDevice, { platform: 'web' }> {
    const subscription: WebPushSubscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/synthetic-' + randomUUID(), expirationTime: null,
      keys: { p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString('base64url'), auth: Buffer.alloc(16, 2).toString('base64url') } };
    return { platform: 'web', installationId: randomUUID(), subscription, bindingId: randomUUID(), bookingUpdates: true, marketing: true, notices: true };
  }
  it('stores browser credentials in the dedicated RLS table and shares native eligibility without exposing private identity in payloads', async () => {
    const f = await fixture(), web = registration();
    await f.db.registerPushDevice(f.id, web, operation(f.customer));
    const native: RegisterPushDevice = { installationId: randomUUID(), platform: 'ios', token: 'ExpoPushToken[synthetic-' + randomUUID() + ']', bookingUpdates: true, marketing: true };
    await f.db.registerPushDevice(f.id, native, operation(f.customer));
    const test = await f.db.queuePushTest(f.id, web.installationId, 'booking', operation(f.customer));
    const nativeTest = await f.db.queuePushTest(f.id, native.installationId, 'booking', operation(f.customer));
    now = new Date(now.getTime() + 10_000);
    const nativeJobs = await f.db.claimPushJobs(100, 60);
    expect(nativeJobs).toHaveLength(1); expect(nativeJobs[0]).toMatchObject({ id: nativeTest.id, token: native.token });
    expect(nativeJobs[0]).not.toHaveProperty('subscription');
    const webJobs = await f.db.claimPushJobs(100, 60, ['web']);
    expect(webJobs).toHaveLength(1); expect(webJobs[0]).toMatchObject({ id: test.id, transport: 'web', subscription: web.subscription, bindingId: web.bindingId });
    expect(webJobs[0].token).toMatch(/^webpush:[a-f0-9]{64}$/);
    for (const privateValue of [f.customer.uid, f.second.uid, '架空会員', 'customerPhone']) expect(JSON.stringify(webJobs[0].data)).not.toContain(privateValue);
    await f.db.completeWebPushJob(test.id, webJobs[0].leaseId);
    expect((await f.db.getPushTest(f.id, test.id, f.customer)).state).toBe('delivered');
    expect((await pool.query("SELECT c.relrowsecurity,c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='tamaya' AND c.relname='web_push_subscriptions'")).rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
  });
  it('rejects unverified, foreign-project and nonmember registration and hides another installation', async () => {
    const f = await fixture(), web = registration();
    for (const actor of [{ ...f.customer, emailVerified: false }, { ...f.customer, projectId: 'wrong-project' }, { ...f.customer, uid: 'unknown-user' }]) {
      await expect(f.db.registerPushDevice(f.id, web, operation(actor))).rejects.toBeDefined();
    }
    await f.db.registerPushDevice(f.id, web, operation(f.customer));
    await expect(f.db.queuePushTest(f.id, web.installationId, 'booking', operation(f.second))).rejects.toMatchObject({ code: 'PUSH_DEVICE_NOT_REGISTERED' });
    await f.db.unregisterPushDevice(f.id, web.installationId, operation(f.second));
    expect((await pool.query('SELECT 1 FROM tamaya.web_push_subscriptions w JOIN tamaya.push_devices d ON d.id=w.device_id WHERE d.store_id=$1', [f.id])).rowCount).toBe(1);
  });
  it('transfers one endpoint atomically and rejects queued delivery to the previous account', async () => {
    const f = await fixture(), web = registration();
    await f.db.registerPushDevice(f.id, web, operation(f.customer));
    const previous = await f.db.queuePushTest(f.id, web.installationId, 'booking', operation(f.customer));
    const replacement = { ...web, installationId: randomUUID(), bindingId: randomUUID() };
    const other = new PostgresCommerceDatabase(independent, { storeId: f.id, now: () => now });
    await other.registerPushDevice(f.id, replacement, operation(f.second));
    now = new Date(now.getTime() + 10_000);
    expect(await f.db.claimPushJobs(100, 60, ['web'])).toEqual([]);
    const current = await f.db.queuePushTest(f.id, replacement.installationId, 'booking', operation(f.second));
    now = new Date(now.getTime() + 10_000);
    const jobs = await f.db.claimPushJobs(100, 60, ['web']); expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ id: current.id, bindingId: replacement.bindingId });
    expect((await pool.query('SELECT state,error_code FROM tamaya.push_deliveries WHERE id=$1', [previous.id])).rows[0]).toEqual({ state: 'failed', error_code: 'recipient_inactive' });
    expect((await pool.query('SELECT count(*)::int AS count FROM tamaya.push_devices WHERE store_id=$1', [f.id])).rows[0].count).toBe(1);
  });
  it('rechecks category consent and disables a gone endpoint without changing native device consent', async () => {
    const f = await fixture(), web = registration();
    await f.db.registerPushDevice(f.id, web, operation(f.customer));
    const test = await f.db.queuePushTest(f.id, web.installationId, 'booking', operation(f.customer));
    await f.db.registerPushDevice(f.id, { ...web, bookingUpdates: false }, operation(f.customer));
    now = new Date(now.getTime() + 10_000);
    expect(await f.db.claimPushJobs(100, 60, ['web'])).toEqual([]);
    expect((await f.db.getPushTest(f.id, test.id, f.customer)).state).toBe('failed');
    await f.db.registerPushDevice(f.id, web, operation(f.customer));
    const token = (await pool.query('SELECT token FROM tamaya.push_devices WHERE store_id=$1 AND installation_id=$2', [f.id, web.installationId])).rows[0].token;
    await f.db.disablePushDevice(token);
    await expect(f.db.queuePushTest(f.id, web.installationId, 'booking', operation(f.customer))).rejects.toMatchObject({ code: 'PUSH_DEVICE_NOT_REGISTERED' });
  });
  it('uses the same notice, time-sale and reservation/chat outbox with recipient and role filtering', async () => {
    const f = await fixture(), web = registration(), staffWeb = registration();
    await f.db.registerPushDevice(f.id, web, operation(f.customer)); await f.db.registerPushDevice(f.id, staffWeb, operation(f.owner));
    const offer = await f.db.saveOffer(f.id, { name: '架空のお菓子', description: '検証', priceYen: 500, published: true }, operation(f.owner));
    const booking = await f.db.requestReservation(f.id, { offerId: offer.id, expectedOfferVersion: offer.version, quantity: 1,
      desiredPickupAt: new Date(now.getTime() + 3_600_000).toISOString(), note: '', customerName: '架空氏名', customerPhone: '09012345678' }, operation(f.customer));
    await f.db.decideReservation(f.id, booking.id, { decision: 'approve', expectedVersion: booking.version }, operation(f.owner));
    await f.db.sendReservationMessage(f.id, booking.id, '公開しない本文', operation(f.owner), true);
    await f.db.saveNoticeAndNotify(f.id, { title: '架空の公開お知らせ', body: '一般公開の案内', notify: true } as never, operation(f.owner));
    await f.db.announceTimeSale(f.id, { title: '架空のタイムセール', body: '一般公開の案内' }, operation(f.owner));
    const jobs = await f.db.claimPushJobs(100, 60, ['web']);
    expect(new Set(jobs.map(job => job.data.type))).toEqual(new Set(['reservation', 'notice', 'time_sale']));
    const serialized = JSON.stringify(jobs);
    for (const privateValue of ['公開しない本文', '架空氏名', '09012345678']) expect(serialized).not.toContain(privateValue);
    expect(jobs.some(job => job.data.eventId.startsWith('message:'))).toBe(true);
  });
  it('revocation, logout and withdrawal erase subscriptions and cancel the corresponding queued tests', async () => {
    const f = await fixture(), web = registration();
    await f.db.registerPushDevice(f.id, web, operation(f.customer));
    await f.db.queuePushTest(f.id, web.installationId, 'booking', operation(f.customer));
    await f.db.unregisterPushDevice(f.id, web.installationId, operation(f.customer));
    expect((await pool.query('SELECT 1 FROM tamaya.push_devices WHERE store_id=$1', [f.id])).rowCount).toBe(0);
    await f.db.registerPushDevice(f.id, web, operation(f.customer));
    await f.db.queuePushTest(f.id, web.installationId, 'booking', operation(f.customer));
    await membership.requestDeletion(f.id, f.customer);
    now = new Date(now.getTime() + 10_000);
    expect(await f.db.claimPushJobs(100, 60, ['web'])).toEqual([]);
    await membership.completeDeletion((await membership.pendingDeletions(f.projectId))[0].id);
    expect((await pool.query('SELECT 1 FROM tamaya.web_push_subscriptions w JOIN tamaya.push_devices d ON d.id=w.device_id WHERE d.store_id=$1', [f.id])).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM tamaya.push_deliveries WHERE store_id=$1', [f.id])).rowCount).toBe(0);
  });
  it('reruns update 12 without changing existing native/browser device identities, grants or consent', async () => {
    const f = await fixture(), web = registration(); await f.db.registerPushDevice(f.id, web, operation(f.customer));
    const before = (await pool.query('SELECT d.*,w.subscription,w.binding_id,w.created_at AS subscription_created FROM tamaya.push_devices d JOIN tamaya.web_push_subscriptions w ON w.device_id=d.id WHERE d.store_id=$1', [f.id])).rows;
    await pool.query(await readFile(new URL('../supabase/012_web_push.sql', import.meta.url), 'utf8'));
    expect(await f.db.webPushSchemaReady()).toBe(true);
    expect((await pool.query('SELECT d.*,w.subscription,w.binding_id,w.created_at AS subscription_created FROM tamaya.push_devices d JOIN tamaya.web_push_subscriptions w ON w.device_id=d.id WHERE d.store_id=$1', [f.id])).rows).toEqual(before);
  });
});
