import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import type { AccountSnapshot, ServerCoupon, StoreInfo } from '../../shared/contracts.js';
import { COUPON_PRESENTATION_HEADER, COUPON_PRESENTATION_VERSION } from '../../shared/signupReward.js';
import { createProductionApp } from '../src/production/app.js';
import type { ProductionDatabasePort, ProductionIdentity, ProductionMutation, ProductionVerifier } from '../src/production/types.js';

const clock = new Date('2026-12-22T03:00:00.000Z');
const coupon: ServerCoupon = { id: 'signup-11111111-2222-4333-8444-555555555555', issuedAt: clock.toISOString(), expiresAt: null, usedAt: null,
  status: 'available', source: 'signup', benefit: { kind: 'yen', value: 100, label: '会員登録100円引きチケット' },
  eligibleProducts: ['店頭の商品'], combinationRule: '他の割引と併用できます。', policyVersion: 'signup-v1', redemptionMinimumPurchaseYen: 500 };
const member = { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', number: '1234567890', nickname: '架空の会員', stamps: 0, createdAt: clock.toISOString(), stampHistory: [], coupons: [coupon] };
const identity = (uid: string, projectId = 'tamayaapp', emailVerified = true): ProductionIdentity => ({ uid, projectId, emailVerified, authTime: clock.getTime() / 1000 });
const opened: Array<{ close(): Promise<void> }> = [];
afterEach(async () => { await Promise.all(opened.splice(0).map(app => app.close())); });

async function fixture(ready = true, supportsRedemption = true) {
  const store = JSON.parse(await readFile(new URL('../config/tamaya.json', import.meta.url), 'utf8')) as StoreInfo;
  const calls: Array<{ storeId: string; id: string; confirmed: boolean; operation: ProductionMutation }> = [];
  const methods: Partial<ProductionDatabasePort> = {
    getStore: async () => structuredClone(store), amountlessStampReady: async () => true,
    signupRewardsReady: async () => ready,
    getMe: async (): Promise<AccountSnapshot> => ({ member: structuredClone(member), staff: null }),
    getStaff: async (_store, actor) => actor.uid === 'staff' ? { uid: actor.uid, role: 'staff', active: true } : null,
    ...(supportsRedemption ? { redeemSignupCoupon: async (storeId: string, id: string, confirmed: boolean, operation: ProductionMutation) => {
      calls.push({ storeId, id, confirmed, operation });
      return { member: { ...structuredClone(member), coupons: [{ ...structuredClone(coupon), usedAt: clock.toISOString(), status: 'used' as const }] },
        coupon: { ...structuredClone(coupon), usedAt: clock.toISOString(), status: 'used' as const } };
    } } : {}),
  };
  const verifier: ProductionVerifier = {
    verify: async token => token === 'staff-token' ? identity('staff') : token === 'foreign-project' ? identity('staff', 'other-project') : token === 'unverified' ? identity('member', 'tamayaapp', false) : identity('member'),
    deleteUser: async () => {}, verifyStaffUid: async () => {},
  };
  const app = await createProductionApp({ db: methods as ProductionDatabasePort, verifier, projectId: 'tamayaapp', storeId: 'tamaya',
    qrSecret: 'signup-http-fixture-only-key-000000', now: () => clock, allowedOrigins: ['https://app.example.test'] });
  opened.push(app);
  const headers = { authorization: 'Bearer staff-token', 'idempotency-key': 'signup-http-operation-0001', [COUPON_PRESENTATION_HEADER]: COUPON_PRESENTATION_VERSION };
  return { app, calls, headers };
}

describe('registration ticket HTTP boundaries', () => {
  it('advertises the feature version and actual readiness without relying on app installation', async () => {
    for (const ready of [true, false]) {
      const { app } = await fixture(ready);
      const response = await app.inject('/health'); expect(response.statusCode).toBe(200);
      expect(response.json().features).toMatchObject({ signupRewardsVersion: 1, signupRewardsReady: ready });
    }
  });

  it('supports the versioned coupon header in web preflight and keeps new no-expiry tickets out of legacy responses', async () => {
    const { app } = await fixture();
    const preflight = await app.inject({ method: 'OPTIONS', url: '/v1/stores/tamaya/me', headers: { origin: 'https://app.example.test',
      'access-control-request-method': 'GET', 'access-control-request-headers': 'Authorization,' + COUPON_PRESENTATION_HEADER } });
    expect(preflight.statusCode).toBe(204); expect(preflight.headers['access-control-allow-headers']).toContain(COUPON_PRESENTATION_HEADER);
    const old = await app.inject({ url: '/v1/stores/tamaya/me', headers: { authorization: 'Bearer member-token' } });
    expect(old.statusCode).toBe(200); expect(old.json().member.coupons).toEqual([]);
    const current = await app.inject({ url: '/v1/stores/tamaya/me', headers: { authorization: 'Bearer member-token', [COUPON_PRESENTATION_HEADER]: COUPON_PRESENTATION_VERSION } });
    expect(current.json().member.coupons).toEqual([coupon]);
  });

  it('requires a verified staff identity and a bound idempotency key before redemption', async () => {
    const { app, calls, headers } = await fixture();
    for (const [authorization, expected] of [[undefined, 401], ['Bearer member-token', 403], ['Bearer unverified', 403], ['Bearer foreign-project', 401]] as const) {
      const response = await app.inject({ method: 'POST', url: `/v1/stores/tamaya/staff/coupons/${coupon.id}/redeem-signup`,
        headers: Object.fromEntries(Object.entries({ ...headers, authorization }).filter(([, value]) => value !== undefined)), payload: { eligiblePurchaseConfirmed: true } });
      expect(response.statusCode).toBe(expected);
    }
    const missingKey = await app.inject({ method: 'POST', url: `/v1/stores/tamaya/staff/coupons/${coupon.id}/redeem-signup`,
      headers: { authorization: headers.authorization }, payload: { eligiblePurchaseConfirmed: true } });
    expect(missingKey.statusCode).toBe(400); expect(calls).toEqual([]);
  });

  it('accepts only explicit true confirmation and never accepts a fabricated purchase amount', async () => {
    const { app, calls, headers } = await fixture();
    for (const payload of [{}, { eligiblePurchaseConfirmed: false }, { eligiblePurchaseConfirmed: 'true' }, { eligiblePurchaseConfirmed: true, purchaseAmountYen: 500 }]) {
      const response = await app.inject({ method: 'POST', url: `/v1/stores/tamaya/staff/coupons/${coupon.id}/redeem-signup`, headers, payload });
      expect(response.statusCode).toBe(400);
    }
    expect(calls).toEqual([]);
    const response = await app.inject({ method: 'POST', url: `/v1/stores/tamaya/staff/coupons/${coupon.id}/redeem-signup`, headers, payload: { eligiblePurchaseConfirmed: true } });
    expect(response.statusCode).toBe(200); expect(response.json().coupon).toMatchObject({ id: coupon.id, source: 'signup', expiresAt: null, status: 'used' });
    expect(calls).toHaveLength(1); expect(calls[0]).toMatchObject({ storeId: 'tamaya', id: coupon.id, confirmed: true,
      operation: { actor: { uid: 'staff', projectId: 'tamayaapp' }, idempotencyKey: headers['idempotency-key'] } });
  });

  it('keeps an older database adapter fail-closed on the new action', async () => {
    const { app, headers } = await fixture(false, false);
    const response = await app.inject({ method: 'POST', url: `/v1/stores/tamaya/staff/coupons/${coupon.id}/redeem-signup`, headers, payload: { eligiblePurchaseConfirmed: true } });
    expect(response.statusCode).toBe(503); expect(response.json()).toMatchObject({ error: { code: 'UPDATE_REQUIRED' } });
  });
});
