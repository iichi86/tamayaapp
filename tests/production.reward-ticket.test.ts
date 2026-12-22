import { describe, expect, it } from 'vitest';
import type { ServerCoupon } from '../shared/contracts';
import { isNonExpiringSignupCoupon, rewardTicketCondition, rewardTicketDeadline, rewardTicketStatus } from '../src/production/rewardTicketPresentation';

const ticket = (overrides: Partial<ServerCoupon> = {}): ServerCoupon => ({
  id: 'ticket-a', issuedAt: '2026-12-12T00:00:00Z', expiresAt: '2027-01-01T00:00:00Z', usedAt: null,
  status: 'available', benefit: { kind: 'item', label: '生菓子おひとつ' }, eligibleProducts: ['生菓子'],
  combinationRule: '併用可', policyVersion: 'test-policy', redemptionMinimumPurchaseYen: 0, source: 'stamp', ...overrides,
});

describe('server-issued reward ticket presentation', () => {
  it('keeps the server used/expired decision and expires available tickets at the exact boundary', () => {
    const coupon = ticket();
    if (coupon.expiresAt === null) throw new Error('Finite stamp ticket expected');
    const expires = Date.parse(coupon.expiresAt);
    expect(rewardTicketStatus(coupon, expires - 1)).toBe('available');
    expect(rewardTicketStatus(coupon, expires)).toBe('expired');
    expect(rewardTicketStatus(coupon, expires + 1)).toBe('expired');
    expect(rewardTicketStatus(ticket({ status: 'used' }), expires - 1)).toBe('used');
    expect(rewardTicketStatus(ticket({ status: 'expired' }), expires - 1)).toBe('expired');
  });
  it('does not describe an invalid time as usable', () => {
    expect(rewardTicketStatus(ticket({ expiresAt: 'invalid' }), 0)).toBe('expired');
    expect(rewardTicketStatus(ticket(), Number.NaN)).toBe('expired');
    expect(rewardTicketDeadline(ticket({ expiresAt: 'invalid' }))).toBeNull();
  });
  it('shows birthday month-end in Japan rather than the exclusive start of the next month', () => {
    const birthday = ticket({ source: 'birthday', expiresAt: '2026-12-31T15:00:00.000Z' });
    expect(rewardTicketDeadline(birthday)).toBe('2026/12/31 23:59');
    expect(rewardTicketDeadline(ticket({ expiresAt: birthday.expiresAt }))).toBe('2027/1/1 00:00');
    expect(rewardTicketDeadline(ticket({ source: 'birthday', expiresAt: '2028-02-29T15:00:00.000Z' })))
      .toBe('2028/2/29 23:59');
  });
  it('keeps birthday purchase conditions separate from the stamp reward without adding a cash discount', () => {
    expect(rewardTicketCondition(ticket())).toBe('特典の交換時に追加の購入は必要ありません');
    expect(rewardTicketCondition(ticket({ source: 'birthday', benefit: { kind: 'yen', value: 300, label: '300円引き' },
      redemptionMinimumPurchaseYen: 500 }))).toBe('割引前の税込500円以上のお買い上げで使えます');
    expect(rewardTicketCondition(ticket({ redemptionMinimumPurchaseYen: 1000 }))).toBe('1,000円以上のお買い上げで使えます');
    expect(rewardTicketCondition(ticket({ source: 'birthday' }))).toBe('ご利用条件は詳細をご確認ください');
  });
  it('keeps only explicit non-expiring signup tickets available across months while preserving server-used status', () => {
    const signup = ticket({ source: 'signup', expiresAt: null, benefit: { kind: 'yen', value: 100, label: '会員登録100円引きチケット' }, redemptionMinimumPurchaseYen: 500 });
    expect(isNonExpiringSignupCoupon(signup)).toBe(true);
    expect(rewardTicketStatus(signup, Date.parse('2036-12-31T15:00:00Z'))).toBe('available');
    expect(rewardTicketStatus({ ...signup, status: 'used', usedAt: '2026-12-13T03:00:00Z' }, 0)).toBe('used');
    expect(rewardTicketStatus({ ...signup, status: 'expired' }, 0)).toBe('expired');
    expect(rewardTicketStatus(signup, Number.NaN)).toBe('expired');
    expect(rewardTicketDeadline(signup)).toBeNull();
    expect(rewardTicketCondition(signup)).toBe('割引前の税込500円以上のお買い上げで使えます');
    expect(rewardTicketCondition({ ...signup, redemptionMinimumPurchaseYen: 700 })).toBe('割引前の税込700円以上のお買い上げで使えます');
  });
  it('does not turn malformed stamp or birthday expiration into an unlimited ticket', () => {
    for (const source of [undefined, 'stamp', 'birthday'] as const) {
      const invalid = ticket({ source, expiresAt: null });
      expect(isNonExpiringSignupCoupon(invalid)).toBe(false);
      expect(rewardTicketStatus(invalid, 0)).toBe('expired');
      expect(rewardTicketDeadline(invalid)).toBeNull();
    }
  });
});
