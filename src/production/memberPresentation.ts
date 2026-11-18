import type { MemberPresentation } from '../../shared/contracts';

/** Only the explicit signed member-card format may be shown without expiry.
 * Signature and live membership are verified by the staff API, never the UI.
 */
export function isCurrentMemberPresentation(value: MemberPresentation, now: number): boolean {
  if (!value || typeof value.qr !== 'string' || !value.qr || value.qr.length > 2048 || !Number.isFinite(now)) return false;
  if (value.expiresAt === null) return value.kind === 'member' && /^tamaya-member:v2\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value.qr);
  return typeof value.expiresAt === 'string' && Number.isFinite(Date.parse(value.expiresAt)) && Date.parse(value.expiresAt) > now;
}

/** Stable cards need no rotation. Old servers still issue expiring v1 cards. */
export function memberPresentationRefreshDelay(value: MemberPresentation, now: number): number | null {
  if (value.expiresAt === null) return null;
  return Math.max(1000, Math.min(60_000, Date.parse(value.expiresAt) - now - 30_000));
}
