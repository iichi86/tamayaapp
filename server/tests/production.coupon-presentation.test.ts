import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { legacyCouponPayload, registerCouponPresentationCompatibility } from '../src/production/couponPresentationCompatibility.js';

const finite = { id: 'stamp-ticket', source: 'stamp', expiresAt: '2027-03-22T00:00:00Z', status: 'available', benefit: { kind: 'item', label: '生菓子' } };
const birthday = { ...finite, id: 'birthday-ticket', source: 'birthday', benefit: { kind: 'yen', value: 300, label: '誕生日300円' } };
const signup = { ...finite, id: 'signup-11111111-2222-4333-8444-555555555555', source: 'signup', expiresAt: null, benefit: { kind: 'yen', value: 100, label: '会員登録100円引きチケット' } };
const member = { id: 'member-a', nickname: '確認会員', stamps: 0, coupons: [finite, birthday, signup] };
const header = 'x-tamaya-coupon-version';

describe('coupon presentation compatibility', () => {
  it('keeps stored snapshots intact while hiding only signup coupon values from old account/member/result shapes', () => {
    const shapes = [{ member, staff: null }, member, { member, coupon: signup }, { member, coupon: finite }];
    const before = JSON.stringify(shapes);
    const old = shapes.map(legacyCouponPayload) as Array<Record<string, any>>;
    expect(old[0].member.coupons).toEqual([finite, birthday]);
    expect(old[1].coupons).toEqual([finite, birthday]);
    expect(old[2].coupon).toBeNull(); expect(old[3].coupon).toEqual(finite);
    expect(old[0].member.stamps).toBe(0);
    expect(JSON.stringify(shapes)).toBe(before);
  });

  it.each([undefined, '1', '3', '2, 2', 'true'])('finite-only clients (%s) cannot receive the non-expiring signup DTO', async version => {
    const app = Fastify(); registerCouponPresentationCompatibility(app);
    app.get('/me', async (_request, reply) => { reply.header('Vary', 'Origin'); return { member, staff: null }; });
    try {
      const response = await app.inject({ method: 'GET', url: '/me', headers: version ? { [header]: version } : {} });
      expect(response.statusCode).toBe(200); expect(response.json().member.coupons).toEqual([finite, birthday]);
      expect(response.headers.vary).toBe('Origin, ' + header);
    } finally { await app.close(); }
  });

  it('version two preserves the real null expiry and registration identity', async () => {
    const app = Fastify(); registerCouponPresentationCompatibility(app);
    app.get('/me', async () => ({ member, staff: null }));
    try {
      const response = await app.inject({ method: 'GET', url: '/me', headers: { [header]: '2' } });
      expect(response.json().member.coupons).toEqual([finite, birthday, signup]);
      expect(response.json().member.coupons[2].expiresAt).toBeNull(); expect(response.headers.vary).toBe(header);
    } finally { await app.close(); }
  });

  it('registration and redemption projections retain unchanged balances, finite rewards and current used status', async () => {
    const app = Fastify(); registerCouponPresentationCompatibility(app);
    const used = { ...signup, status: 'used', usedAt: '2026-12-22T06:00:00Z' };
    app.post('/register', async () => member);
    app.post('/redeem', async () => ({ member: { ...member, coupons: [finite, birthday, used] }, coupon: used }));
    try {
      const old = await app.inject({ method: 'POST', url: '/register' });
      expect(old.json().coupons).toEqual([finite, birthday]); expect(old.json().stamps).toBe(0);
      const modern = await app.inject({ method: 'POST', url: '/redeem', headers: { [header]: '2' } });
      expect(modern.json().coupon).toEqual(used); expect(modern.json().member.coupons[2]).toEqual(used);
      expect((await app.inject({ method: 'POST', url: '/redeem' })).json().coupon).toBeNull();
    } finally { await app.close(); }
  });

  it('leaves public policy, chat text, errors and HTML alone', async () => {
    const app = Fastify(); registerCouponPresentationCompatibility(app);
    const payload = { source: 'signup', title: '分類ではなく案内文字', messages: [{ text: 'signup と書かれた本文' }], signupReward: { enabled: true, version: 'signup-v1' } };
    app.get('/public', async () => payload); app.get('/page', async (_request, reply) => reply.type('text/html').send('<p>signup</p>'));
    try {
      const response = await app.inject('/public'); expect(response.json()).toEqual(payload); expect(response.headers.vary).toBeUndefined();
      expect((await app.inject('/page')).body).toBe('<p>signup</p>');
      expect((await app.inject('/missing')).json().statusCode).toBe(404);
    } finally { await app.close(); }
  });
});
