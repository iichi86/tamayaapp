import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import type { ServerCoupon, StoreInfo } from '../../shared/contracts.js';
import { PostgresDatabase } from '../src/production/database.js';
import type { ProductionIdentity, ProductionMutation } from '../src/production/types.js';

const url = process.env.TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('PostgreSQL registration tickets: one immutable no-expiry 100/500 grant per member', () => {
  const pool = new Pool({ connectionString: url, max: 6 }), independent = new Pool({ connectionString: url, max: 5 });
  let clock = new Date('2026-12-22T03:00:00.000Z');
  const db = new PostgresDatabase(pool, { now: () => clock }), other = new PostgresDatabase(independent, { now: () => clock });
  const stores: string[] = [];
  beforeAll(async () => { await db.migrate(); }, 30_000);
  afterAll(async () => {
    try { await pool.query('DELETE FROM tamaya.stamp_events WHERE store_id=ANY($1::text[])', [stores]); }
    finally { await pool.end(); await independent.end(); }
  });
  const actor = (uid: string, projectId: string): ProductionIdentity => ({ uid, projectId, emailVerified: true, authTime: clock.getTime() / 1000 });
  const operation = (identity: ProductionIdentity, fingerprint: string, key = randomUUID()): ProductionMutation => ({ actor: identity, fingerprint, idempotencyKey: key });
  async function fixture(enabled = true) {
    clock = new Date('2026-12-22T03:00:00.000Z');
    const id = `signup-${randomUUID().slice(0, 12)}`, projectId = `demo-${id}`; stores.push(id);
    const store: StoreInfo = {
      id, name: '登録特典の検証専用店', area: 'テスト', address: null, phone: null, hours: null, informationSource: null,
      products: [{ id: 'test', name: '架空の商品' }], operator: { name: '検証用', phone: '000', email: null },
      reward: { version: 'stamp-test-v1', stampsRequired: 5, validityDays: 90, dailyLimit: 1, timeZone: 'Asia/Tokyo',
        benefit: { kind: 'item', label: '検証用の生菓子1個' }, minimumPurchaseYen: 500, redemptionMinimumPurchaseYen: 0,
        eligibleProducts: ['架空の商品'], combinationRule: '他の特典・割引と併用できます。', operationsEnabled: true },
      signupReward: { enabled, version: 'signup-v1' },
      legal: { termsVersion: 'terms-test-v1', privacyVersion: 'privacy-test-v1', termsText: '検証用規約', privacyText: '検証用方針', supportText: '検証窓口', privacyUrl: null, supportUrl: null },
    };
    await db.upsertStore(store, projectId);
    const owner = actor(`owner-${id}`, projectId), staff = actor(`staff-${id}`, projectId), customer = actor(`customer-${id}`, projectId);
    await db.bootstrapOwner(id, owner.uid);
    const registration = { nickname: '架空の会員', acceptedTermsVersion: store.legal.termsVersion, acceptedPrivacyVersion: store.legal.privacyVersion };
    await db.register(id, staff, { ...registration, nickname: '架空のスタッフ' });
    await db.setStaff(id, staff.uid, 'staff', true, operation(owner, 'fixture-staff'));
    return { id, projectId, store, owner, staff, customer, registration };
  }
  const signup = (coupons: ServerCoupon[]) => coupons.find(coupon => coupon.source === 'signup')!;

  it('issues exactly one at registration across independent retries, without changing stamps or finite coupons', async () => {
    const f = await fixture();
    const members = await Promise.all(Array.from({ length: 12 }, (_, index) => (index % 2 ? db : other).register(f.id, f.customer, f.registration)));
    const coupon = signup(members[0].coupons);
    expect(coupon).toMatchObject({ id: expect.stringMatching(/^signup-/), source: 'signup', expiresAt: null, usedAt: null,
      benefit: { kind: 'yen', value: 100, label: '会員登録100円引きチケット' }, redemptionMinimumPurchaseYen: 500,
      eligibleProducts: ['店頭の商品'], combinationRule: f.store.reward.combinationRule, policyVersion: 'signup-v1' });
    for (const member of members) expect(member).toMatchObject({ id: members[0].id, stamps: 0, stampHistory: [], coupons: [coupon] });
    expect((await pool.query('SELECT count(*)::int AS count FROM tamaya.signup_reward_tickets WHERE store_id=$1 AND member_id=$2', [f.id, members[0].id])).rows[0].count).toBe(1);
    expect((await pool.query('SELECT * FROM tamaya.coupons WHERE store_id=$1', [f.id])).rows).toEqual([]);
    expect(signup((await db.getMe(f.id, f.customer)).member!.coupons)).toEqual(coupon);
  });

  it('backfills active existing members once and skips accounts awaiting deletion', async () => {
    const f = await fixture(false);
    const member = await db.register(f.id, f.customer, f.registration);
    const deleting = actor(`pending-${f.id}`, f.projectId);
    await db.register(f.id, deleting, f.registration);
    await db.requestDeletion(f.id, deleting);
    expect(member.coupons).toEqual([]);
    await pool.query("UPDATE tamaya.stores SET info=jsonb_set(info,'{signupReward,enabled}','true'::jsonb) WHERE id=$1", [f.id]);
    const sql = await readFile(new URL('../supabase/011_signup_rewards.sql', import.meta.url), 'utf8');
    await pool.query(sql);
    const rows = (await pool.query('SELECT id,member_id,issued_at FROM tamaya.signup_reward_tickets WHERE store_id=$1 ORDER BY id', [f.id])).rows;
    expect(rows).toHaveLength(2); expect(rows.some(row => row.member_id === member.id)).toBe(true);
    expect(new Set(rows.map(row => row.issued_at.toISOString())).size).toBe(1);
    await pool.query(sql);
    expect((await pool.query('SELECT id,member_id,issued_at FROM tamaya.signup_reward_tickets WHERE store_id=$1 ORDER BY id', [f.id])).rows).toEqual(rows);
  });

  it('fills the old-server rollout gap under concurrent customer and staff reads', async () => {
    const f = await fixture(false), member = await db.register(f.id, f.customer, f.registration);
    await pool.query("UPDATE tamaya.stores SET info=jsonb_set(info,'{signupReward,enabled}','true'::jsonb) WHERE id=$1", [f.id]);
    const snapshots = await Promise.all(Array.from({ length: 10 }, (_, index) => index % 2
      ? other.getMember(f.id, member.id, f.staff) : db.getMe(f.id, f.customer).then(value => value.member!)));
    const first = signup(snapshots[0].coupons);
    for (const snapshot of snapshots) expect(signup(snapshot.coupons)).toEqual(first);
    expect((await pool.query('SELECT count(*)::int AS count FROM tamaya.signup_reward_tickets WHERE store_id=$1 AND member_id=$2', [f.id, member.id])).rows[0].count).toBe(1);
  });

  it('requires explicit purchase confirmation and staff authorization, and never uses the legacy redemption endpoint', async () => {
    const f = await fixture(), member = await db.register(f.id, f.customer, f.registration), coupon = signup(member.coupons);
    await expect(db.redeemSignupCoupon(f.id, coupon.id, false, operation(f.staff, 'missing-confirmation'))).rejects.toMatchObject({ code: 'PURCHASE_CONFIRMATION_REQUIRED' });
    await expect(db.redeemSignupCoupon(f.id, coupon.id, true, operation(f.customer, 'customer-forbidden'))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(db.redeemSignupCoupon(f.id, coupon.id, true, operation({ ...f.staff, projectId: 'foreign-project' }, 'foreign-project'))).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    await expect(db.redeemCoupon(f.id, coupon.id, 500, operation(f.staff, 'legacy-not-valid'))).rejects.toMatchObject({ code: 'COUPON_NOT_FOUND' });
    expect((await pool.query('SELECT used_at,used_purchase_amount_yen FROM tamaya.signup_reward_tickets WHERE id=$1', [coupon.id])).rows[0]).toEqual({ used_at: null, used_purchase_amount_yen: null });
  });

  it('redeems once across concurrent connections and safely replays a lost response without inventing 500 yen', async () => {
    const f = await fixture(), member = await db.register(f.id, f.customer, f.registration), coupon = signup(member.coupons);
    const receipt = operation(f.staff, 'redeem-once');
    const [first, replay] = await Promise.all([db.redeemSignupCoupon(f.id, coupon.id, true, receipt), other.redeemSignupCoupon(f.id, coupon.id, true, receipt)]);
    expect(replay).toEqual(first); expect(first.coupon).toMatchObject({ id: coupon.id, status: 'used', expiresAt: null });
    await expect(db.redeemSignupCoupon(f.id, coupon.id, true, operation(f.staff, 'second-redemption'))).rejects.toMatchObject({ code: 'COUPON_USED' });
    const stored = (await pool.query('SELECT used_purchase_amount_yen,used_at FROM tamaya.signup_reward_tickets WHERE id=$1', [coupon.id])).rows[0];
    expect(stored.used_purchase_amount_yen).toBeNull(); expect(stored.used_at.toISOString()).toBe(clock.toISOString());
    expect((await db.stats(f.id, f.staff)).redemptionsToday).toBe(1);
    const markers = (await pool.query('SELECT response FROM tamaya.idempotency WHERE store_id=$1 AND key=$2', [f.id, receipt.idempotencyKey])).rows;
    expect(markers).toEqual([{ response: { format: 'member-effect-v1', couponId: coupon.id } }]);
    expect(signup((await db.getMe(f.id, f.customer)).member!.coupons).id).toBe(coupon.id);
  });

  it('does not expire, hide behind 100 newer coupons or change the issued snapshot when policy text changes', async () => {
    const f = await fixture(), member = await db.register(f.id, f.customer, f.registration), ticket = signup(member.coupons);
    await pool.query(`INSERT INTO tamaya.coupons(id,store_id,member_id,issued_at,expires_at,policy_version,benefit,eligible_products,combination_rule,redemption_minimum_purchase_yen)
      SELECT gen_random_uuid(),$1,$2,$3::timestamptz + value*interval '1 second',$3::timestamptz+interval '90 days','test',
        '{"kind":"item","label":"架空特典"}'::jsonb,'["架空商品"]'::jsonb,'検証',0 FROM generate_series(1,110) value`, [f.id, member.id, clock]);
    await pool.query("UPDATE tamaya.stores SET info=jsonb_set(info,'{reward,combinationRule}','\"新しい案内\"'::jsonb) WHERE id=$1", [f.id]);
    clock = new Date('2040-01-01T00:00:00.000Z');
    const fresh = (await db.getMe(f.id, { ...f.customer, authTime: clock.getTime() / 1000 })).member!;
    expect(fresh.coupons).toHaveLength(101); expect(signup(fresh.coupons)).toEqual(ticket);
    const used = await db.redeemSignupCoupon(f.id, ticket.id, true, operation({ ...f.staff, authTime: clock.getTime() / 1000 }, 'many-years-later'));
    expect(used.coupon.status).toBe('used');
  });

  it('retains the owned ticket while operations pause and prevents issuing or redeeming during the pause', async () => {
    const f = await fixture(), member = await db.register(f.id, f.customer, f.registration), ticket = signup(member.coupons);
    expect(await db.signupRewardsReady(f.id)).toBe(true);
    const pausedPolicies = [
      { ...f.store, signupReward: { enabled: false, version: 'signup-v1' } },
      { ...f.store, reward: { ...f.store.reward, operationsEnabled: false } },
      { ...f.store, reward: { ...f.store.reward, combinationRule: '   ' } },
    ];
    for (const [index, policy] of pausedPolicies.entries()) {
      await pool.query('UPDATE tamaya.stores SET info=$2::jsonb WHERE id=$1', [f.id, JSON.stringify(policy)]);
      expect(await db.signupRewardsReady(f.id)).toBe(false);
      expect(signup((await db.getMe(f.id, f.customer)).member!.coupons)).toEqual(ticket);
      await expect(db.redeemSignupCoupon(f.id, ticket.id, true, operation(f.staff, 'paused-' + index))).rejects.toMatchObject({ code: 'RULES_NOT_READY' });
      const newMember = await db.register(f.id, actor(`new-paused-${index}-${f.id}`, f.projectId), f.registration);
      expect(newMember.coupons).toEqual([]);
    }
  });

  it('deletes no active grant during retention maintenance and anonymizes then purges withdrawn tickets', async () => {
    const f = await fixture(), member = await db.register(f.id, f.customer, f.registration), ticket = signup(member.coupons);
    clock = new Date(clock.getTime() + 91 * 86400_000);
    await db.purgeDetachedRecords(f.id, f.projectId);
    expect(signup((await db.getMe(f.id, f.customer)).member!.coupons).id).toBe(ticket.id);
    const account = { ...f.customer, authTime: clock.getTime() / 1000 };
    await db.requestDeletion(f.id, account);
    await expect(db.redeemSignupCoupon(f.id, ticket.id, true, operation(f.staff, 'during-withdrawal'))).rejects.toMatchObject({ code: 'MEMBER_NOT_FOUND' });
    const job = (await db.pendingDeletions(f.projectId)).find(value => value.uid === account.uid)!;
    await db.completeDeletion(job.id);
    const detached = (await pool.query('SELECT member_id FROM tamaya.signup_reward_tickets WHERE id=$1', [ticket.id])).rows[0];
    expect(detached.member_id).toBeNull();
    await db.purgeDetachedRecords(f.id, f.projectId);
    expect((await pool.query('SELECT id FROM tamaya.signup_reward_tickets WHERE id=$1', [ticket.id])).rows).toEqual([]);
  });

  it('keeps former schema-10 registration, reads, stats and finite redemption functional', async () => {
    const f = await fixture();
    const client = await pool.connect();
    try {
      await client.query('BEGIN'); await client.query('DELETE FROM tamaya.schema_migrations WHERE version=11');
      await client.query('COMMIT');
      const member = await db.register(f.id, f.customer, f.registration);
      expect(member.coupons).toEqual([]); expect((await db.getMe(f.id, f.customer)).member!.coupons).toEqual([]);
      expect(await db.signupRewardsReady(f.id)).toBe(false);
      await expect(db.redeemSignupCoupon(f.id, 'signup-' + randomUUID(), true, operation(f.staff, 'legacy-schema'))).rejects.toMatchObject({ code: 'UPDATE_REQUIRED' });
      expect((await db.stats(f.id, f.staff)).members).toBe(2);
    } finally {
      await client.query('ROLLBACK'); await client.query('INSERT INTO tamaya.schema_migrations(version) VALUES(11) ON CONFLICT DO NOTHING'); client.release();
    }
  });

  it('enforces tenant/member uniqueness, RLS and immutable discount/purchase constraints', async () => {
    const f = await fixture(), member = await db.register(f.id, f.customer, f.registration), ticket = signup(member.coupons);
    const row = (await pool.query("SELECT relrowsecurity,relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='tamaya' AND c.relname='signup_reward_tickets'")).rows[0];
    expect(row).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    for (const sql of ["UPDATE tamaya.signup_reward_tickets SET benefit='{}'::jsonb WHERE id=$1", 'UPDATE tamaya.signup_reward_tickets SET redemption_minimum_purchase_yen=0 WHERE id=$1', 'UPDATE tamaya.signup_reward_tickets SET used_purchase_amount_yen=500 WHERE id=$1']) {
      await expect(pool.query(sql, [ticket.id])).rejects.toMatchObject({ code: '23514' });
    }
    const foreign = await fixture();
    await expect(pool.query('UPDATE tamaya.signup_reward_tickets SET store_id=$2 WHERE id=$1', [ticket.id, foreign.id])).rejects.toMatchObject({ code: '23503' });
    expect((await pool.query('SELECT member_id FROM tamaya.signup_reward_tickets WHERE id=$1', [ticket.id])).rows[0].member_id).toBe(member.id);
  });
});
