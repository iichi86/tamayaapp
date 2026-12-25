import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import type { BirthdayMonthInput, ServerCoupon, StoreInfo } from '../../shared/contracts.js';
import { PostgresDatabase } from '../src/production/database.js';
import type { ProductionIdentity, ProductionMutation } from '../src/production/types.js';

// Only an explicitly provided disposable PostgreSQL database is used here.
// No Firebase, push provider, payment service, or production data is contacted.
const databaseUrl = process.env.TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite('PostgreSQL birthday rewards (real transactions and independent connections)', () => {
  const admin = new Pool({ connectionString: databaseUrl, max: 5 });
  const independent = new Pool({ connectionString: databaseUrl, max: 4 });
  const fixtureStoreIds: string[] = [];
  let clock = new Date('2026-12-10T03:00:00.000Z');
  const db = new PostgresDatabase(admin, { now: () => clock });
  const other = new PostgresDatabase(independent, { now: () => clock });
  beforeAll(async () => { await db.migrate(); }, 30_000);
  afterAll(async () => {
    // A legacy-schema test in production.database temporarily adds NOT NULL to
    // stamp amounts. Do not leave this suite's amountless visits in its way.
    try { await admin.query('DELETE FROM tamaya.stamp_events WHERE store_id=ANY($1::text[])', [fixtureStoreIds]); }
    finally { await admin.end(); await independent.end(); }
  });

  const mutation = (actor: ProductionIdentity, fingerprint: string, key = randomUUID()): ProductionMutation => ({ actor, fingerprint, idempotencyKey: key });
  const identity = (uid: string, projectId: string): ProductionIdentity => ({ uid, projectId, emailVerified: true, authTime: clock.getTime() / 1000 });
  async function fixture() {
    clock = new Date('2026-12-10T03:00:00.000Z');
    const id = `birthday-${randomUUID().slice(0, 12)}`;
    fixtureStoreIds.push(id);
    const projectId = `demo-${id}`;
    const store: StoreInfo = {
      id, name: '検証専用の誕生日特典店', area: 'テスト', address: null, phone: null, hours: null, informationSource: null,
      products: [{ id: 'test', name: '検証用商品' }], operator: { name: '検証用', phone: '000', email: null },
      reward: { version: 'test-stamp-1', stampsRequired: 5, validityDays: 90, dailyLimit: 1, timeZone: 'Asia/Tokyo', minimumPurchaseYen: 500, redemptionMinimumPurchaseYen: 0,
        benefit: { kind: 'item', label: '検証用スタンプ特典' }, eligibleProducts: ['検証用商品'], combinationRule: '既存条件どおり併用可', operationsEnabled: true },
      legal: { termsVersion: 'test-birthday-terms-1', privacyVersion: 'test-birthday-privacy-1', termsText: 'テスト', privacyText: 'テスト', supportText: 'テスト', privacyUrl: null, supportUrl: null },
    };
    const owner = identity(`owner-${id}`, projectId), staff = identity(`staff-${id}`, projectId), customer = identity(`customer-${id}`, projectId);
    const secondCustomer = identity(`second-${id}`, projectId);
    await db.upsertStore(store, projectId);
    await db.bootstrapOwner(id, owner.uid);
    const input = { nickname: '架空の会員', acceptedTermsVersion: store.legal.termsVersion, acceptedPrivacyVersion: store.legal.privacyVersion };
    await db.register(id, staff, { ...input, nickname: '検証スタッフ' });
    await db.setStaff(id, staff.uid, 'staff', true, mutation(owner, 'fixture-add-staff'));
    const member = await db.register(id, customer, input);
    await db.register(id, secondCustomer, { ...input, nickname: '別の架空会員' });
    return { id, projectId, store, owner, staff, customer, secondCustomer, member, input };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  function monthInput(f: Fixture, month = 12): BirthdayMonthInput {
    return { month, acceptedTermsVersion: f.store.legal.termsVersion, acceptedPrivacyVersion: f.store.legal.privacyVersion };
  }
  async function issue(f: Fixture, month = 12): Promise<ServerCoupon> {
    const snapshot = await db.registerBirthdayMonth(f.id, monthInput(f, month), mutation(f.customer, 'register-birth-month'));
    const coupon = snapshot.member?.coupons.find(item => item.source === 'birthday');
    if (!coupon) throw new Error('Expected a birthday coupon in its eligible month');
    return coupon;
  }
  async function annualIssues(f: Fixture) {
    return (await admin.query('SELECT * FROM tamaya.birthday_coupon_issues WHERE store_id=$1 AND member_id=$2 ORDER BY issue_year', [f.id, f.member.id])).rows;
  }
  async function patchReward(f: Fixture, changes: Partial<StoreInfo['reward']>) {
    // Model a legacy/incomplete administrative configuration without bypassing
    // the real runtime checks or weakening upsertStore's normal validation.
    await admin.query("UPDATE tamaya.stores SET info=jsonb_set(info,'{reward}',(info->'reward') || $2::jsonb) WHERE id=$1", [f.id, JSON.stringify(changes)]);
  }

  it('keeps birth month optional and issues an immutable 300/500 coupon without changing stamps', async () => {
    const f = await fixture();
    expect((await db.getMe(f.id, f.customer)).birthday).toEqual({ ready: true, month: null, year: 2026 });
    const coupon = await issue(f);
    expect(coupon).toMatchObject({ source: 'birthday', birthdayYear: 2026, benefit: { kind: 'yen', value: 300 }, redemptionMinimumPurchaseYen: 500,
      eligibleProducts: ['店頭の商品'], combinationRule: f.store.reward.combinationRule, expiresAt: '2026-12-31T15:00:00.000Z' });
    const snapshot = await db.getMe(f.id, f.customer);
    expect(snapshot.birthday).toEqual({ ready: true, month: 12, year: 2026 });
    expect(snapshot.member).toMatchObject({ stamps: 0, stampHistory: [] });
    const stored = (await admin.query('SELECT * FROM tamaya.member_birthdays WHERE store_id=$1 AND member_id=$2', [f.id, f.member.id])).rows[0];
    expect(stored).toMatchObject({ birth_month: 12, accepted_terms_version: f.store.legal.termsVersion, accepted_privacy_version: f.store.legal.privacyVersion });
    expect(Object.keys(stored).sort()).toEqual(['accepted_privacy_version', 'accepted_terms_version', 'birth_month', 'member_id', 'registered_at', 'store_id']);
    expect(await annualIssues(f)).toHaveLength(1);
  });

  it('validates month and latest consent, and binds registration to a verified active member', async () => {
    const f = await fixture();
    for (const month of [0, 13, -1, 1.5, Number.NaN, '12', null]) {
      await expect(db.registerBirthdayMonth(f.id, { ...monthInput(f), month } as BirthdayMonthInput, mutation(f.customer, 'invalid-month'))).rejects.toMatchObject({ statusCode: 400 });
    }
    for (const input of [{ ...monthInput(f), acceptedTermsVersion: 'old' }, { ...monthInput(f), acceptedPrivacyVersion: 'old' }]) {
      await expect(db.registerBirthdayMonth(f.id, input, mutation(f.customer, 'old-consent'))).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });
    }
    for (const actor of [{ ...f.customer, emailVerified: false }, identity('not-a-member', f.projectId), { ...f.customer, projectId: 'wrong-project' }]) {
      await expect(db.registerBirthdayMonth(f.id, monthInput(f), mutation(actor, 'invalid-actor'))).rejects.toBeDefined();
    }
    expect(await annualIssues(f)).toHaveLength(0);
    expect((await db.getMe(f.id, f.customer)).birthday?.month).toBeNull();
  });

  it('sets the month once, supports a safe retry, and rejects changing either the month or an operation', async () => {
    const f = await fixture(), request = mutation(f.customer, 'one-birthday-registration');
    const [first, replay] = await Promise.all([
      db.registerBirthdayMonth(f.id, monthInput(f), request), other.registerBirthdayMonth(f.id, monthInput(f), request),
    ]);
    expect(first).toEqual(replay);
    await expect(db.registerBirthdayMonth(f.id, monthInput(f), mutation(f.customer, 'same-month-new-operation'))).resolves.toHaveProperty('birthday.month', 12);
    await expect(db.registerBirthdayMonth(f.id, monthInput(f, 1), mutation(f.customer, 'change-birthday'))).rejects.toMatchObject({ statusCode: 409 });
    await expect(db.registerBirthdayMonth(f.id, monthInput(f, 1), { ...request, fingerprint: 'changed-registration' })).rejects.toMatchObject({ statusCode: 409 });
    expect(await annualIssues(f)).toHaveLength(1);
    expect((await db.getMe(f.id, f.customer)).birthday?.month).toBe(12);
  });

  it('waits until the birthday month and issues exactly once across independent concurrent getMe requests', async () => {
    const f = await fixture();
    const before = await db.registerBirthdayMonth(f.id, monthInput(f, 1), mutation(f.customer, 'january-registration'));
    expect(before.member?.coupons).toEqual([]);
    clock = new Date('2026-12-31T14:59:59.999Z');
    expect((await db.getMe(f.id, f.customer)).birthday?.year).toBe(2026);
    expect(await annualIssues(f)).toHaveLength(0);
    clock = new Date('2026-12-31T15:00:00.000Z');
    const snapshots = await Promise.all(Array.from({ length: 12 }, (_, index) => (index % 2 ? db : other).getMe(f.id, f.customer)));
    const coupons = snapshots.map(snapshot => snapshot.member!.coupons.find(coupon => coupon.source === 'birthday')!);
    expect(new Set(coupons.map(coupon => coupon.id)).size).toBe(1);
    expect(coupons[0]).toMatchObject({ birthdayYear: 2027, issuedAt: clock.toISOString(), expiresAt: '2027-01-31T15:00:00.000Z' });
    expect(snapshots[0].birthday).toEqual({ ready: true, month: 1, year: 2027 });
    expect(await annualIssues(f)).toHaveLength(1);
  });

  it('expires at the exclusive JST month boundary and renews only in the next birthday year', async () => {
    const f = await fixture(), coupon = await issue(f);
    clock = new Date('2026-12-31T15:00:00.000Z');
    await expect(db.redeemBirthdayCoupon(f.id, coupon.id, true, mutation(f.staff, 'expired-birthday'))).rejects.toMatchObject({ statusCode: 409 });
    expect((await db.getMe(f.id, f.customer)).member?.coupons.filter(item => item.source === 'birthday')).toHaveLength(1);
    clock = new Date('2027-11-30T15:00:00.000Z');
    const next = (await db.getMe(f.id, f.customer)).member!.coupons.filter(item => item.source === 'birthday');
    expect(next).toHaveLength(2);
    expect(next.find(item => item.birthdayYear === 2027)).toMatchObject({ expiresAt: '2027-12-31T15:00:00.000Z' });
    expect((await annualIssues(f)).map(row => row.issue_year)).toEqual([2026, 2027]);
  });

  it('uses the actual February length in leap and non-leap years', async () => {
    const f = await fixture();
    await db.registerBirthdayMonth(f.id, monthInput(f, 2), mutation(f.customer, 'february-registration'));
    clock = new Date('2027-01-31T15:00:00.000Z');
    const ordinary = (await db.getMe(f.id, f.customer)).member!.coupons.find(item => item.birthdayYear === 2027);
    expect(ordinary?.expiresAt).toBe('2027-02-28T15:00:00.000Z');
    clock = new Date('2028-01-31T15:00:00.000Z');
    const leap = (await db.getMe(f.id, f.customer)).member!.coupons.find(item => item.birthdayYear === 2028);
    expect(leap?.expiresAt).toBe('2028-02-29T15:00:00.000Z');
  });

  it('preserves visible coupons while paused, prevents new lazy issuance, and blocks registration/redemption', async () => {
    const f = await fixture(), coupon = await issue(f);
    await db.registerBirthdayMonth(f.id, monthInput(f, 1), mutation(f.secondCustomer, 'january-before-pause'));
    await patchReward(f, { operationsEnabled: false });
    expect(await db.birthdayRewardsReady()).toBe(true); // Schema availability is separate from operational policy.
    expect((await db.getMe(f.id, f.customer)).member?.coupons.find(item => item.id === coupon.id)).toEqual(coupon);
    await expect(db.registerBirthdayMonth(f.id, monthInput(f), mutation(f.customer, 'registration-while-paused'))).rejects.toMatchObject({ code: 'RULES_NOT_READY', statusCode: 409 });
    await expect(db.redeemBirthdayCoupon(f.id, coupon.id, true, mutation(f.staff, 'redeem-while-paused'))).rejects.toMatchObject({ code: 'RULES_NOT_READY', statusCode: 409 });
    clock = new Date('2026-12-31T15:00:00.000Z');
    const waiting = await db.getMe(f.id, f.secondCustomer);
    expect(waiting.birthday).toEqual({ ready: true, month: 1, year: 2027 });
    expect(waiting.member?.coupons).toEqual([]);
    expect((await admin.query('SELECT * FROM tamaya.birthday_coupon_issues WHERE store_id=$1 AND issue_year=2027', [f.id])).rows).toEqual([]);
    await patchReward(f, { operationsEnabled: true });
    expect((await db.getMe(f.id, f.secondCustomer)).member?.coupons.find(item => item.source === 'birthday')).toMatchObject({ birthdayYear: 2027, benefit: { kind: 'yen', value: 300 } });
  });

  it('rechecks the current pause policy before replaying registration and a completed redemption', async () => {
    const f = await fixture(), registration = mutation(f.customer, 'registration-before-pause');
    const first = await db.registerBirthdayMonth(f.id, monthInput(f), registration);
    const coupon = first.member!.coupons.find(item => item.source === 'birthday')!;
    const redemption = mutation(f.staff, 'redemption-before-pause');
    const used = await db.redeemBirthdayCoupon(f.id, coupon.id, true, redemption);
    await patchReward(f, { operationsEnabled: false });
    await expect(other.registerBirthdayMonth(f.id, monthInput(f), registration)).rejects.toMatchObject({ code: 'RULES_NOT_READY', statusCode: 409 });
    await expect(other.redeemBirthdayCoupon(f.id, coupon.id, true, redemption)).rejects.toMatchObject({ code: 'RULES_NOT_READY', statusCode: 409 });
    expect((await db.getMe(f.id, f.customer)).member?.coupons.find(item => item.id === coupon.id)).toEqual(used.coupon);
    expect(await annualIssues(f)).toHaveLength(1);
  });

  it('requires an explicit combination rule and never substitutes an invented rule for missing configuration', async () => {
    const f = await fixture();
    await db.registerBirthdayMonth(f.id, monthInput(f, 1), mutation(f.customer, 'january-before-missing-rule'));
    clock = new Date('2026-12-31T15:00:00.000Z');
    for (const combinationRule of [null, '', '   ']) {
      await patchReward(f, { combinationRule });
      expect((await db.getMe(f.id, f.customer)).birthday).toEqual({ ready: true, month: 1, year: 2027 });
      expect((await db.getMe(f.id, f.customer)).member?.coupons).toEqual([]);
      await expect(db.registerBirthdayMonth(f.id, monthInput(f, 1), mutation(f.secondCustomer, 'missing-combination'))).rejects.toMatchObject({ code: 'RULES_NOT_READY', statusCode: 409 });
      await expect(db.redeemBirthdayCoupon(f.id, randomUUID(), true, mutation(f.staff, 'missing-combination-redeem'))).rejects.toMatchObject({ code: 'RULES_NOT_READY', statusCode: 409 });
    }
    expect(await annualIssues(f)).toHaveLength(0);
    await patchReward(f, { combinationRule: f.store.reward.combinationRule });
    expect((await db.getMe(f.id, f.customer)).member?.coupons.find(item => item.source === 'birthday')?.combinationRule).toBe(f.store.reward.combinationRule);
  });

  it('issues and redeems the fixed birthday reward independently from an unconfigured stamp benefit', async () => {
    const f = await fixture();
    await patchReward(f, { benefit: null });
    const coupon = await issue(f);
    expect(coupon).toMatchObject({ benefit: { kind: 'yen', value: 300 }, redemptionMinimumPurchaseYen: 500, combinationRule: f.store.reward.combinationRule });
    await expect(db.grantVisitStamp(f.id, f.member.id, mutation(f.staff, 'missing-stamp-benefit'))).rejects.toMatchObject({ code: 'RULES_NOT_READY' });
    const redeemed = await db.redeemBirthdayCoupon(f.id, coupon.id, true, mutation(f.staff, 'birthday-without-stamp-benefit'));
    expect(redeemed.coupon).toMatchObject({ source: 'birthday', birthdayYear: 2026, usedAt: clock.toISOString() });
    expect(redeemed.member.stamps).toBe(0);
  });

  it('requires staff confirmation of a 500-yen pre-discount purchase without inventing an amount', async () => {
    const f = await fixture(), coupon = await issue(f);
    for (const confirmation of [false, undefined, 1, 'true']) {
      await expect(db.redeemBirthdayCoupon(f.id, coupon.id, confirmation as boolean, mutation(f.staff, 'unconfirmed-birthday'))).rejects.toMatchObject({ statusCode: 400 });
    }
    for (const amount of [0, 499, 500]) {
      await expect(db.redeemCoupon(f.id, coupon.id, amount, mutation(f.staff, 'generic-birthday-' + amount))).rejects.toBeDefined();
    }
    const redeemed = await db.redeemBirthdayCoupon(f.id, coupon.id, true, mutation(f.staff, 'confirmed-birthday'));
    expect(redeemed.coupon).toMatchObject({ id: coupon.id, source: 'birthday', birthdayYear: 2026, redemptionMinimumPurchaseYen: 500, usedAt: clock.toISOString() });
    expect((await admin.query('SELECT used_at,used_purchase_amount_yen FROM tamaya.coupons WHERE id=$1', [coupon.id])).rows[0]).toEqual({ used_at: clock, used_purchase_amount_yen: null });
    expect(redeemed.member.stamps).toBe(0);
    expect(await db.audit(f.id, f.owner)).toEqual([]);
  });

  it('checks staff, store, and campaign before redeeming or replaying a coupon', async () => {
    const f = await fixture(), elsewhere = await fixture(), coupon = await issue(f), foreign = await issue(elsewhere);
    for (const actor of [f.customer, f.secondCustomer, { ...f.staff, emailVerified: false }]) {
      await expect(db.redeemBirthdayCoupon(f.id, coupon.id, true, mutation(actor, 'nonstaff-birthday'))).rejects.toMatchObject({ statusCode: 403 });
    }
    await expect(db.redeemBirthdayCoupon(f.id, foreign.id, true, mutation(f.staff, 'wrong-store-coupon'))).rejects.toMatchObject({ statusCode: 404 });
    await expect(db.redeemBirthdayCoupon(f.id, coupon.id, true, mutation(elsewhere.staff, 'wrong-project'))).rejects.toMatchObject({ statusCode: 401 });
    const request = mutation(f.staff, 'staff-before-revocation');
    await db.redeemBirthdayCoupon(f.id, coupon.id, true, request);
    await db.setStaff(f.id, f.staff.uid, 'staff', false, mutation(f.owner, 'revoke-birthday-staff'));
    await expect(db.redeemBirthdayCoupon(f.id, coupon.id, true, request)).rejects.toMatchObject({ statusCode: 403 });
    expect((await db.getMe(f.id, f.secondCustomer)).member?.coupons).toEqual([]);
  });

  it('serializes one redemption and replays the same effect without a second discount', async () => {
    const f = await fixture(), coupon = await issue(f), request = mutation(f.staff, 'one-redemption');
    const [first, replay] = await Promise.all([
      db.redeemBirthdayCoupon(f.id, coupon.id, true, request), other.redeemBirthdayCoupon(f.id, coupon.id, true, request),
    ]);
    expect(first).toEqual(replay);
    await expect(db.redeemBirthdayCoupon(f.id, coupon.id, true, mutation(f.staff, 'second-birthday-use'))).rejects.toMatchObject({ statusCode: 409 });
    expect(await annualIssues(f)).toHaveLength(1);
    expect((await admin.query('SELECT count(*)::int AS count FROM tamaya.idempotency WHERE store_id=$1 AND actor_uid=$2 AND key=$3', [f.id, f.staff.uid, request.idempotencyKey])).rows[0].count).toBe(1);
  });

  it('leaves stamp coupon earning/redemption unchanged and rejects it at the birthday endpoint', async () => {
    const f = await fixture();
    let normal: ServerCoupon | null = null;
    for (let day = 10; day <= 14; day++) {
      clock = new Date(`2026-12-${day}T03:00:00.000Z`);
      normal = (await db.grantVisitStamp(f.id, f.member.id, mutation(f.staff, 'normal-stamp-' + day))).coupon;
    }
    expect(normal).not.toBeNull();
    await expect(db.redeemBirthdayCoupon(f.id, normal!.id, true, mutation(f.staff, 'pretend-birthday'))).rejects.toBeDefined();
    const result = await db.redeemCoupon(f.id, normal!.id, 0, mutation(f.staff, 'normal-stamp-use'));
    expect(result.coupon.benefit).toEqual(f.store.reward.benefit);
    expect(result.coupon.redemptionMinimumPurchaseYen).toBe(0);
    expect(result.member.stamps).toBe(0);
    expect(result.member.stampHistory).toHaveLength(5);
    expect(await annualIssues(f)).toHaveLength(0);
  });

  it('erases private birth month, annual links, and cached receipts when the member is deleted', async () => {
    const f = await fixture(), coupon = await issue(f);
    await db.redeemBirthdayCoupon(f.id, coupon.id, true, mutation(f.staff, 'birthday-before-deletion'));
    await db.requestDeletion(f.id, f.customer);
    await expect(db.getMe(f.id, f.customer)).rejects.toMatchObject({ code: 'ACCOUNT_DELETING' });
    const job = (await db.pendingDeletions(f.projectId))[0];
    await db.completeDeletion(job.id);
    expect((await admin.query('SELECT * FROM tamaya.member_birthdays WHERE store_id=$1 AND member_id=$2', [f.id, f.member.id])).rows).toEqual([]);
    expect(await annualIssues(f)).toHaveLength(0);
    expect((await admin.query('SELECT * FROM tamaya.idempotency WHERE store_id=$1 AND (actor_uid=$2 OR member_id=$3)', [f.id, f.customer.uid, f.member.id])).rows).toEqual([]);
    expect((await admin.query('SELECT member_id FROM tamaya.coupons WHERE id=$1', [coupon.id])).rows).toEqual([{ member_id: null }]);
  });

  it('protects both private tables with forced RLS and server-only grants', async () => {
    const f = await fixture();
    await issue(f);
    const security = (await admin.query("SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='tamaya' AND c.relname IN ('member_birthdays','birthday_coupon_issues') ORDER BY c.relname")).rows;
    expect(security).toEqual([
      { relname: 'birthday_coupon_issues', relrowsecurity: true, relforcerowsecurity: true },
      { relname: 'member_birthdays', relrowsecurity: true, relforcerowsecurity: true },
    ]);
    await admin.query("DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF; IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF; END $$");
    const migration = await readFile(new URL('../supabase/007_birthday_rewards.sql', import.meta.url), 'utf8');
    await admin.query(migration);
    for (const role of ['anon', 'authenticated']) {
      for (const table of ['member_birthdays', 'birthday_coupon_issues']) {
        const grants = (await admin.query('SELECT has_table_privilege($1,$2,\'SELECT,INSERT,UPDATE,DELETE\') AS allowed', [role, `tamaya.${table}`])).rows[0];
        expect(grants.allowed).toBe(false);
      }
    }
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE tamaya_api');
      expect((await client.query('SELECT birth_month FROM tamaya.member_birthdays WHERE store_id=$1', [f.id])).rows).toEqual([{ birth_month: 12 }]);
    } finally { await client.query('ROLLBACK'); client.release(); }
  });

  it('prevents cross-member issue links and coupon-only deletion from resetting the annual allowance', async () => {
    const f = await fixture(), coupon = await issue(f);
    const second = (await db.getMe(f.id, f.secondCustomer)).member!;
    const unrelatedCoupon = randomUUID();
    await admin.query(`INSERT INTO tamaya.coupons(id,store_id,member_id,issued_at,expires_at,policy_version,benefit,eligible_products,combination_rule)
      SELECT $2,store_id,member_id,issued_at,expires_at,policy_version,benefit,eligible_products,combination_rule FROM tamaya.coupons WHERE id=$1`, [coupon.id, unrelatedCoupon]);
    await expect(admin.query('INSERT INTO tamaya.birthday_coupon_issues(store_id,member_id,issue_year,coupon_id,issued_at) VALUES($1,$2,2027,$3,$4)', [f.id, second.id, unrelatedCoupon, clock])).rejects.toMatchObject({ code: '23503' });
    await expect(admin.query('DELETE FROM tamaya.coupons WHERE id=$1', [coupon.id])).rejects.toMatchObject({ code: '23503' });
    expect((await db.getMe(f.id, f.customer)).member?.coupons.filter(item => item.source === 'birthday')).toHaveLength(1);
    expect(await annualIssues(f)).toHaveLength(1);
  });

  it('reapplies migrations including the original schema without replacing private data or entitlements', async () => {
    const f = await fixture(), coupon = await issue(f);
    await db.migrate();
    await db.migrate();
    expect(await db.birthdayRewardsReady()).toBe(true);
    expect((await db.getMe(f.id, f.customer)).birthday?.month).toBe(12);
    expect((await db.getMe(f.id, f.customer)).member?.coupons.find(item => item.source === 'birthday')?.id).toBe(coupon.id);
    expect(await annualIssues(f)).toHaveLength(1);
    expect((await admin.query('SELECT version FROM tamaya.schema_migrations ORDER BY version')).rows.map(row => row.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it('keeps existing member and stamp operations working when birthday migration is not installed', async () => {
    const f = await fixture();
    let normal: ServerCoupon | null = null;
    for (let day = 10; day <= 14; day++) {
      clock = new Date(`2026-12-${day}T03:00:00.000Z`);
      normal = (await db.grantVisitStamp(f.id, f.member.id, mutation(f.staff, 'legacy-stamp-' + day))).coupon;
    }
    clock = new Date('2026-12-15T03:00:00.000Z');
    // Renames are limited to this disposable test database and restored even on failure.
    await admin.query('ALTER TABLE tamaya.birthday_coupon_issues RENAME TO birthday_coupon_issues_test_hidden');
    await admin.query('ALTER TABLE tamaya.member_birthdays RENAME TO member_birthdays_test_hidden');
    await admin.query('DELETE FROM tamaya.schema_migrations WHERE version=7');
    try {
      expect(await db.birthdayRewardsReady()).toBe(false);
      expect((await db.getMe(f.id, f.customer)).birthday).toEqual({ ready: false, month: null, year: 2026 });
      expect((await db.grantVisitStamp(f.id, f.member.id, mutation(f.staff, 'legacy-visit'))).member.stamps).toBe(1);
      expect((await db.redeemCoupon(f.id, normal!.id, 0, mutation(f.staff, 'legacy-coupon-use'))).coupon.usedAt).toBe(clock.toISOString());
      await expect(db.registerBirthdayMonth(f.id, monthInput(f), mutation(f.customer, 'migration-not-ready'))).rejects.toMatchObject({ statusCode: 503 });
      await expect(db.redeemBirthdayCoupon(f.id, randomUUID(), true, mutation(f.staff, 'birthday-not-ready'))).rejects.toMatchObject({ statusCode: 503 });
    } finally {
      await admin.query('ALTER TABLE tamaya.member_birthdays_test_hidden RENAME TO member_birthdays');
      await admin.query('ALTER TABLE tamaya.birthday_coupon_issues_test_hidden RENAME TO birthday_coupon_issues');
      await admin.query('INSERT INTO tamaya.schema_migrations(version) VALUES(7) ON CONFLICT DO NOTHING');
    }
    expect(await db.birthdayRewardsReady()).toBe(true);
  });
});
