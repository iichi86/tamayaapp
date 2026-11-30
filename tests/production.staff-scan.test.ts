import { describe, expect, it, vi } from 'vitest';
import type { ServerMember } from '../shared/contracts';
import { scanStaffVisit } from '../src/production/staffScan';

const member: ServerMember = {
  id: 'current-customer', number: 'M00001', nickname: '会員さん', stamps: 1,
  createdAt: '2026-11-28T00:00:00Z', stampHistory: [], coupons: [{
    id: 'existing-coupon', issuedAt: '2026-11-27T00:00:00Z', expiresAt: '2027-02-25T00:00:00Z',
    usedAt: null, status: 'available', benefit: { kind: 'item', label: '生菓子' },
    eligibleProducts: ['生菓子'], combinationRule: '併用可', policyVersion: 'test', redemptionMinimumPurchaseYen: 0,
  }],
};
const alreadyStamped = { code: 'ALREADY_STAMPED', status: 409 };

describe('staff QR scan handling', () => {
  it('awards once and publishes the authoritative result without a second lookup', async () => {
    const result = { member, coupon: member.coupons[0] };
    const api = { scanAndGrantStamp: vi.fn().mockResolvedValue(result), resolveQr: vi.fn() };
    expect(await scanStaffVisit(api, 'current-qr')).toEqual({ ...result, alreadyStamped: false });
    expect(api.scanAndGrantStamp).toHaveBeenCalledExactlyOnceWith('current-qr');
    expect(api.resolveQr).not.toHaveBeenCalled();
  });

  it('looks up this customer and existing coupons after the same-day cap without another award', async () => {
    const api = { scanAndGrantStamp: vi.fn().mockRejectedValue(alreadyStamped), resolveQr: vi.fn().mockResolvedValue(member) };
    const result = await scanStaffVisit(api, 'current-qr');
    expect(result).toEqual({ member, coupon: null, alreadyStamped: true });
    expect(result.member.coupons[0].id).toBe('existing-coupon');
    expect(api.scanAndGrantStamp).toHaveBeenCalledExactlyOnceWith('current-qr');
    expect(api.resolveQr).toHaveBeenCalledExactlyOnceWith('current-qr');
  });

  it.each([
    { code: 'FORBIDDEN', status: 403 },
    { code: 'UNAUTHENTICATED', status: 401 },
    { code: 'INVALID_QR', status: 400 },
    { code: 'IDEMPOTENCY_CONFLICT', status: 409 },
    { code: 'ALREADY_STAMPED', status: 403 },
    new Error('network failure'),
  ])('propagates other errors without lookup or another award: %j', async (error) => {
    const api = { scanAndGrantStamp: vi.fn().mockRejectedValue(error), resolveQr: vi.fn() };
    await expect(scanStaffVisit(api, 'current-qr')).rejects.toBe(error);
    expect(api.scanAndGrantStamp).toHaveBeenCalledTimes(1);
    expect(api.resolveQr).not.toHaveBeenCalled();
  });

  it('propagates lookup revocation without supplying a previous customer', async () => {
    const revoked = { code: 'FORBIDDEN', status: 403 };
    const api = { scanAndGrantStamp: vi.fn().mockRejectedValue(alreadyStamped), resolveQr: vi.fn().mockRejectedValue(revoked) };
    await expect(scanStaffVisit(api, 'current-qr')).rejects.toBe(revoked);
    expect(api.scanAndGrantStamp).toHaveBeenCalledTimes(1);
    expect(api.resolveQr).toHaveBeenCalledTimes(1);
  });
});
