import { describe, expect, it } from 'vitest';
import type { ServerCoupon, ServerMember, ServerStamp } from '../shared/contracts';
import { observeStampCelebration, type StampCelebrationState } from '../src/production/stampCelebration';

const now = Date.parse('2026-12-12T03:00:00Z');
const stamp = (id: string, at = now - 1000): ServerStamp => ({
  id, createdAt: new Date(at).toISOString(), japanDate: '2026-12-12', purchaseAmountYen: null,
});
const ticket = (id: string, input: Partial<ServerCoupon> = {}): ServerCoupon => ({
  id, issuedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 90 * 86_400_000).toISOString(),
  usedAt: null, status: 'available', benefit: { kind: 'item', label: '生菓子おひとつ' },
  eligibleProducts: ['当日の生菓子'], combinationRule: '併用可', policyVersion: 'reward-1', redemptionMinimumPurchaseYen: 0,
  ...input,
});
const member = (input: Partial<ServerMember> = {}): ServerMember => ({
  id: 'member-a', number: 'member-number-a', nickname: '確認用', stamps: 0,
  createdAt: '2026-11-01T00:00:00Z', stampHistory: [], coupons: [], ...input,
});
function read(previous: StampCelebrationState | null, value: ServerMember | null, input: {
  accountKey?: string | null; required?: number; now?: number;
} = {}) {
  return observeStampCelebration(previous, { accountKey: 'account-a', member: value, required: 5, now, ...input });
}

describe('celebrations use fresh authenticated award evidence', () => {
  it('does not replay stamps or tickets already present on the first load', () => {
    const loaded = member({ stamps: 3, stampHistory: [stamp('old-3'), stamp('old-2', now - 86_400_000)], coupons: [ticket('old-ticket')] });
    const initial = read(null, loaded);
    expect(initial.event).toBeNull();
    expect(read(initial.state, structuredClone(loaded)).event).toBeNull();
  });

  it('acknowledges an ordinary new stamp using its durable event ID', () => {
    const baseline = read(null, member());
    const result = read(baseline.state, member({ stamps: 1, stampHistory: [stamp('visit-1')] }));
    expect(result.event).toEqual({ key: 'stamp:visit-1', kind: 'stamp', accountKey: 'account-a', memberId: 'member-a', position: 1, required: 5, couponId: null });
  });

  it('does not infer an award from a changed balance without a stamp event', () => {
    const baseline = read(null, member({ stamps: 2 }));
    expect(read(baseline.state, member({ stamps: 3 })).event).toBeNull();
    expect(read(baseline.state, member({ stamps: 0, coupons: [ticket('unrelated-ticket')] })).event).toBeNull();
  });

  it.each([undefined, 'stamp'] as const)('recognizes the fifth stamp when the server consumes five and source is %s', source => {
    const oldHistory = [stamp('visit-4', now - 86_400_000)];
    const baseline = read(null, member({ stamps: 4, stampHistory: oldHistory }));
    const result = read(baseline.state, member({ stamps: 0, stampHistory: [stamp('visit-5'), ...oldHistory], coupons: [ticket('earned-ticket', { source })] }));
    expect(result.event).toEqual({ key: 'reward:earned-ticket', kind: 'reward', accountKey: 'account-a', memberId: 'member-a', position: 5, required: 5, couponId: 'earned-ticket' });
  });

  it('does not show a ticket milestone for an unrelated coupon timestamp', () => {
    const baseline = read(null, member({ stamps: 4 }));
    const result = read(baseline.state, member({ stamps: 0, stampHistory: [stamp('visit-5')], coupons: [ticket('different-time', { issuedAt: new Date(now - 2000).toISOString() })] }));
    expect(result.event?.kind).toBe('stamp');
    expect(result.event?.couponId).toBeNull();
  });

  it('excludes birthday coupons even when a new stamp has the same timestamp', () => {
    const baseline = read(null, member());
    const result = read(baseline.state, member({ stamps: 1, stampHistory: [stamp('visit-1')], coupons: [ticket('birthday', { source: 'birthday', birthdayYear: 2026, benefit: { kind: 'yen', value: 300, label: '誕生日300円引き' } })] }));
    expect(result.event?.kind).toBe('stamp');
    expect(result.event?.couponId).toBeNull();
    expect(read(baseline.state, member({ coupons: [ticket('birthday-only', { source: 'birthday' })] })).event).toBeNull();
  });
  it('excludes signup discounts even when their issue time matches a new visit or they arrive on their own', () => {
    const baseline = read(null, member({ stamps: 4 }));
    const signup = ticket('signup-bonus', { source: 'signup', expiresAt: null, benefit: { kind: 'yen', value: 100, label: '会員登録100円引きチケット' }, redemptionMinimumPurchaseYen: 500 });
    const next = read(baseline.state, member({ stamps: 1, stampHistory: [stamp('visit-1')], coupons: [signup] }));
    expect(next.event?.kind).toBe('stamp'); expect(next.event?.couponId).toBeNull();
    expect(read(baseline.state, member({ coupons: [signup] })).event).toBeNull();
    // A malformed finite signup payload is still not a stamp milestone.
    expect(read(baseline.state, member({ stamps: 1, stampHistory: [stamp('visit-1')], coupons: [{ ...signup, expiresAt: new Date(now + 86_400_000).toISOString() }] })).event?.kind).toBe('stamp');
  });

  it.each(['used', 'expired'] as const)('does not present a newly seen %s coupon as a usable reward', status => {
    const baseline = read(null, member({ stamps: 4 }));
    const result = read(baseline.state, member({ stamps: 0, stampHistory: [stamp('visit-5')], coupons: [ticket('not-usable', { status, usedAt: status === 'used' ? new Date(now).toISOString() : null })] }));
    expect(result.event?.kind).toBe('stamp');
    expect(result.event?.couponId).toBeNull();
  });

  it('checks the expiry timestamp even if an old response still labels a ticket available', () => {
    const baseline = read(null, member({ stamps: 4 }));
    const result = read(baseline.state, member({ stamps: 0, stampHistory: [stamp('visit-5')], coupons: [ticket('expired-clock', { expiresAt: new Date(now).toISOString() })] }));
    expect(result.event?.kind).toBe('stamp');
  });

  it('does not turn redemption or clock-driven expiry into another award', () => {
    const history = [stamp('known-visit')];
    const original = member({ stamps: 0, stampHistory: history, coupons: [ticket('known-ticket')] });
    const baseline = read(null, original);
    expect(read(baseline.state, { ...original, coupons: [ticket('known-ticket', { status: 'used', usedAt: new Date(now).toISOString() })] }).event).toBeNull();
    expect(read(baseline.state, { ...original, coupons: [ticket('known-ticket', { status: 'expired' })] }).event).toBeNull();
  });

  it('does not replay duplicate polling, including after a stale response temporarily removes new rows', () => {
    const original = member();
    const baseline = read(null, original);
    const awarded = member({ stamps: 1, stampHistory: [stamp('once-only')] });
    const first = read(baseline.state, awarded);
    expect(first.event?.key).toBe('stamp:once-only');
    const repeated = read(first.state, structuredClone(awarded));
    expect(repeated.event).toBeNull();
    const stale = read(repeated.state, original);
    expect(stale.event).toBeNull();
    expect(read(stale.state, awarded).event).toBeNull();
  });

  it('coalesces batched new awards into one latest notification rather than replaying every visit', () => {
    const baseline = read(null, member());
    const result = read(baseline.state, member({ stamps: 3, stampHistory: [stamp('newest', now - 1000), stamp('middle', now - 2000), stamp('earliest', now - 3000)] }));
    expect(result.event?.key).toBe('stamp:newest');
    expect(result.event?.position).toBe(3);
  });

  it('chooses the latest usable matching ticket from a batch of new stamp events', () => {
    const baseline = read(null, member({ stamps: 4 }));
    const result = read(baseline.state, member({ stampHistory: [stamp('latest-visit', now - 1000), stamp('earlier-visit', now - 2000)], coupons: [ticket('earlier-ticket', { issuedAt: new Date(now - 2000).toISOString() }), ticket('latest-ticket')] }));
    expect(result.event?.key).toBe('reward:latest-ticket');
  });

  it('treats switching the signed-in account as a new baseline', () => {
    const baseline = read(null, member());
    const switched = read(baseline.state, member({ stamps: 1, stampHistory: [stamp('other-account-visit')] }), { accountKey: 'account-b' });
    expect(switched.event).toBeNull();
    expect(read(switched.state, member({ stamps: 2, stampHistory: [stamp('account-a-visit')] })).event).toBeNull();
  });

  it('treats replacement of the member record as a new baseline even under the same account', () => {
    const baseline = read(null, member());
    expect(read(baseline.state, member({ id: 'replacement-member', stamps: 1, stampHistory: [stamp('replacement-visit')] })).event).toBeNull();
  });

  it('does not apply an old stamp milestone to a changed reward policy', () => {
    const baseline = read(null, member({ stamps: 4 }));
    expect(read(baseline.state, member({ stamps: 5, stampHistory: [stamp('new-policy-visit')] }), { required: 10 }).event).toBeNull();
  });

  it('clears observation on logout or missing membership so a later login cannot replay it', () => {
    const baseline = read(null, member());
    expect(read(baseline.state, member(), { accountKey: null })).toEqual({ state: null, event: null });
    const missing = read(baseline.state, null);
    expect(missing).toEqual({ state: null, event: null });
    expect(read(missing.state, member({ stamps: 1, stampHistory: [stamp('while-signed-out')] })).event).toBeNull();
  });

  it('does not celebrate an old historical row that appears behind the newest known visit', () => {
    const known = stamp('known-recent', now - 2000);
    const baseline = read(null, member({ stamps: 2, stampHistory: [known] }));
    const result = read(baseline.state, member({ stamps: 2, stampHistory: [known, stamp('late-history', now - 3000)] }));
    expect(result.event).toBeNull();
  });

  it('does not animate newly discovered visits older than five minutes', () => {
    const baseline = read(null, member());
    expect(read(baseline.state, member({ stamps: 1, stampHistory: [stamp('too-old', now - 300_001)] })).event).toBeNull();
    expect(read(baseline.state, member({ stamps: 1, stampHistory: [stamp('boundary', now - 300_000)] })).event?.key).toBe('stamp:boundary');
  });

  it.each([1, 1000, 60_000, 120_000])('acknowledges a fresh authenticated stamp with the server clock %sms ahead once', skew => {
    const baseline = read(null, member());
    const awarded = member({ stamps: 1, stampHistory: [stamp('clock-skew-visit', now + skew)] });
    const result = read(baseline.state, awarded);
    expect(result.event?.key).toBe('stamp:clock-skew-visit');
    expect(read(result.state, structuredClone(awarded)).event).toBeNull();
    const stale = read(result.state, member());
    expect(read(stale.state, awarded, { now: now + skew }).event).toBeNull();
  });

  it.each([1000, 60_000, 120_000])('celebrates the fifth stamp and matching ticket when the server clock is %sms ahead', skew => {
    const baseline = read(null, member({ stamps: 4 }));
    const awarded = member({ stamps: 0, stampHistory: [stamp('ahead-fifth', now + skew)],
      coupons: [ticket('ahead-earned', { issuedAt: new Date(now + skew).toISOString() })] });
    const result = read(baseline.state, awarded);
    expect(result.event).toMatchObject({ kind: 'reward', key: 'reward:ahead-earned', position: 5, couponId: 'ahead-earned' });
    expect(read(result.state, structuredClone(awarded)).event).toBeNull();
  });

  it('does not turn ahead-of-device historical loading or a birthday coupon into a reward', () => {
    const aheadHistory = member({ stamps: 1, stampHistory: [stamp('historical-ahead', now + 60_000)] });
    const baseline = read(null, aheadHistory);
    expect(baseline.event).toBeNull();
    expect(read(baseline.state, structuredClone(aheadHistory)).event).toBeNull();
    const empty = read(null, member());
    const result = read(empty.state, member({ stamps: 1, stampHistory: [stamp('birthday-coincidence', now + 1000)],
      coupons: [ticket('ahead-birthday', { source: 'birthday', birthdayYear: 2026, issuedAt: new Date(now + 1000).toISOString() })] }));
    expect(result.event).toMatchObject({ kind: 'stamp', couponId: null });
  });

  it('does not celebrate records beyond the two-minute clock tolerance or invalid timestamps', () => {
    const baseline = read(null, member());
    expect(read(baseline.state, member({ stamps: 1, stampHistory: [stamp('future', now + 120_001)] })).event).toBeNull();
    expect(read(baseline.state, member({ stamps: 0, stampHistory: [stamp('future-fifth', now + 120_001)],
      coupons: [ticket('future-ticket', { issuedAt: new Date(now + 120_001).toISOString() })] })).event).toBeNull();
    const invalid = { ...stamp('invalid'), createdAt: 'not-a-date' };
    expect(read(baseline.state, member({ stamps: 1, stampHistory: [invalid] })).event).toBeNull();
  });

  it.each([0, -1, 1.5, Number.NaN, 1001])('does not observe invalid required-stamp value %s', required => {
    const baseline = read(null, member());
    expect(read(baseline.state, member({ stamps: 1, stampHistory: [stamp('visit')] }), { required })).toEqual({ state: null, event: null });
  });

  it('does not observe with an invalid comparison clock', () => {
    expect(read(null, member(), { now: Number.NaN })).toEqual({ state: null, event: null });
  });
});
