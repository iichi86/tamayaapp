import { useCallback, useEffect, useRef, useState } from 'react';
import type { ServerMember } from '../../shared/contracts';
import { observeStampCelebration, type StampCelebrationEvent, type StampCelebrationState } from './stampCelebration';

export function useStampCelebration({ accountKey, member, required, active }: {
  accountKey: string | null; member: ServerMember | null; required: number; active: boolean;
}) {
  const tracker = useRef<StampCelebrationState | null>(null);
  const pausedSnapshot = useRef<ServerMember | null>(null);
  const awaitFreshSnapshot = useRef(false);
  const [event, setEvent] = useState<StampCelebrationEvent | null>(null);
  const rewardAvailable = (value: StampCelebrationEvent) => value.kind !== 'reward' || Boolean(member?.coupons.some(coupon =>
    coupon.id === value.couponId && (coupon.source === undefined || coupon.source === 'stamp')
    && coupon.status === 'available' && typeof coupon.expiresAt === 'string' && Date.parse(coupon.expiresAt) > Date.now()));
  useEffect(() => {
    if (!active || !accountKey || !member) {
      tracker.current = null;
      pausedSnapshot.current = member;
      awaitFreshSnapshot.current = !active;
      setEvent(null);
      return;
    }
    // After background/staff/hidden views, a retained old object is not a fresh
    // baseline. Wait for the next authoritative response, then establish it.
    if (awaitFreshSnapshot.current && member === pausedSnapshot.current) return;
    if (awaitFreshSnapshot.current) {
      tracker.current = null;
      awaitFreshSnapshot.current = false;
    }
    const result = observeStampCelebration(tracker.current, { accountKey, member, required, now: Date.now() });
    tracker.current = result.state;
    if (result.event) setEvent(result.event);
    else setEvent(current => current?.accountKey === accountKey && current.memberId === member.id && current.required === required && rewardAvailable(current) ? current : null);
  }, [accountKey, member, required, active]);
  const eventKey = event?.key;
  const dismiss = useCallback(() => setEvent(current => current?.key === eventKey ? null : current), [eventKey]);
  const current = active && accountKey && member && event?.accountKey === accountKey && event.memberId === member.id && event.required === required && rewardAvailable(event) ? event : null;
  return { event: current, dismiss };
}
