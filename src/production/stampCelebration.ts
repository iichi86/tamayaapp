import type { ServerMember } from '../../shared/contracts';

/** Display-only evidence from consecutive authenticated snapshots, never an award. */
export interface StampCelebrationEvent {
  key: string;
  kind: 'stamp' | 'reward';
  accountKey: string;
  memberId: string;
  position: number;
  required: number;
  couponId: string | null;
}

export interface StampCelebrationState {
  accountKey: string;
  memberId: string;
  required: number;
  stampIds: string[];
  couponIds: string[];
  newestStampAt: number;
}

const KEEP_IDS = 300;
const MAX_EVENT_AGE_MS = 5 * 60_000;
// Authenticated server timestamps can be slightly ahead of an iPhone's clock.
// This tolerance affects decoration only, never stamp balances or coupon use.
const MAX_FUTURE_SKEW_MS = 2 * 60_000;
const time = (value: string) => {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

export function observeStampCelebration(previous: StampCelebrationState | null, input: {
  accountKey: string | null;
  member: ServerMember | null;
  required: number;
  now: number;
}): { state: StampCelebrationState | null; event: StampCelebrationEvent | null } {
  const { accountKey, member, required, now } = input;
  if (!accountKey || !member || !Number.isSafeInteger(required) || required < 1 || required > 1000 || !Number.isFinite(now)) {
    return { state: null, event: null };
  }
  const sameIdentity = previous?.accountKey === accountKey && previous.memberId === member.id && previous.required === required;
  const stampIds = new Set(sameIdentity ? previous.stampIds : []);
  const couponIds = new Set(sameIdentity ? previous.couponIds : []);
  const newStamps = member.stampHistory.filter(stamp => !stampIds.has(stamp.id)
    && time(stamp.createdAt) > 0 && (!sameIdentity || time(stamp.createdAt) >= previous.newestStampAt));
  const freshStamps = newStamps.filter(stamp => time(stamp.createdAt) <= now + MAX_FUTURE_SKEW_MS && now - time(stamp.createdAt) <= MAX_EVENT_AGE_MS);
  const reward = member.coupons.filter(coupon => !couponIds.has(coupon.id) && (coupon.source === undefined || coupon.source === 'stamp')
    && coupon.status === 'available' && typeof coupon.expiresAt === 'string' && time(coupon.expiresAt) > now
    // The server inserts a stamp and its coupon with the same transaction time.
    // An unrelated coupon appearing by itself never claims a stamp milestone.
    && freshStamps.some(stamp => time(stamp.createdAt) === time(coupon.issuedAt)))
    .sort((a, b) => time(b.issuedAt) - time(a.issuedAt) || a.id.localeCompare(b.id))[0];
  for (const stamp of member.stampHistory) stampIds.add(stamp.id);
  for (const coupon of member.coupons) couponIds.add(coupon.id);
  const state: StampCelebrationState = {
    accountKey, memberId: member.id, required,
    stampIds: [...stampIds].slice(-KEEP_IDS), couponIds: [...couponIds].slice(-KEEP_IDS),
    newestStampAt: Math.max(sameIdentity ? previous.newestStampAt : 0, ...member.stampHistory.map(stamp => time(stamp.createdAt))),
  };
  if (!sameIdentity || !freshStamps.length) return { state, event: null };
  const latest = [...freshStamps].sort((a, b) => time(b.createdAt) - time(a.createdAt) || a.id.localeCompare(b.id))[0];
  return {
    state,
    event: {
      key: reward ? `reward:${reward.id}` : `stamp:${latest.id}`,
      kind: reward ? 'reward' : 'stamp', accountKey, memberId: member.id, required,
      position: reward || member.stamps === 0 ? required : Math.min(required, Math.max(1, Math.trunc(member.stamps))),
      couponId: reward?.id ?? null,
    },
  };
}
