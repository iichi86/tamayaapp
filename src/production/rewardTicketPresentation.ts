import type { ServerCoupon } from '../../shared/contracts';

export const COUPON_STATUS_LABELS = { available: '未使用', used: '使用済み', expired: '期限切れ' } as const;

/** A ticket is only a view of a server-issued coupon; it never issues or redeems one. */
export function rewardTicketStatus(coupon: ServerCoupon, now: number): ServerCoupon['status'] {
  if (coupon.status !== 'available') return coupon.status;
  const expires = Date.parse(coupon.expiresAt);
  return Number.isFinite(now) && Number.isFinite(expires) && expires > now ? 'available' : 'expired';
}

export function rewardTicketDeadline(coupon: ServerCoupon): string | null {
  const expires = Date.parse(coupon.expiresAt);
  if (!Number.isFinite(expires)) return null;
  // Birthday expiry is the exclusive start of the following JST month.
  const shown = coupon.source === 'birthday' ? expires - 1 : expires;
  return new Date(shown).toLocaleString('ja-JP', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

export function rewardTicketCondition(coupon: ServerCoupon): string {
  const minimum = coupon.redemptionMinimumPurchaseYen;
  if (coupon.source === 'birthday') {
    return minimum > 0
      ? `割引前の税込${minimum.toLocaleString('ja-JP')}円以上のお買い上げで使えます`
      : 'ご利用条件は詳細をご確認ください';
  }
  return minimum > 0
    ? `${minimum.toLocaleString('ja-JP')}円以上のお買い上げで使えます`
    : '特典の交換時に追加の購入は必要ありません';
}
