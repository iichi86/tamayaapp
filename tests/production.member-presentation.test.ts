import { describe, expect, it } from 'vitest';
import type { MemberPresentation } from '../shared/contracts';
import { isCurrentMemberPresentation, memberPresentationRefreshDelay } from '../src/production/memberPresentation';

describe('member presentation display and legacy compatibility', () => {
  const now = Date.parse('2026-11-18T00:00:00Z');
  const stable: MemberPresentation = { qr: 'tamaya-member:v2.payload.signature', expiresAt: null, kind: 'member' };
  it('keeps an explicit stable member card valid without scheduling rotation', () => {
    expect(isCurrentMemberPresentation(stable, now + 10 * 365 * 86400000)).toBe(true);
    expect(memberPresentationRefreshDelay(stable, now)).toBeNull();
  });
  it('never interprets a missing expiry or legacy card as permanent', () => {
    expect(isCurrentMemberPresentation({ ...stable, kind: undefined }, now)).toBe(false);
    expect(isCurrentMemberPresentation({ ...stable, qr: 'tamaya-member:v1.payload.signature' }, now)).toBe(false);
    expect(isCurrentMemberPresentation({ ...stable, expiresAt: undefined } as unknown as MemberPresentation, now)).toBe(false);
    expect(isCurrentMemberPresentation({ ...stable, qr: '' }, now)).toBe(false);
  });
  it('refreshes legacy server responses before expiry and stops displaying them at expiry', () => {
    const temporary = { qr: 'tamaya-member:v1.payload.signature', expiresAt: new Date(now + 120_000).toISOString() };
    expect(isCurrentMemberPresentation(temporary, now)).toBe(true);
    expect(memberPresentationRefreshDelay(temporary, now)).toBe(60_000);
    expect(memberPresentationRefreshDelay(temporary, now + 60_000)).toBe(30_000);
    expect(isCurrentMemberPresentation(temporary, now + 120_000)).toBe(false);
    expect(isCurrentMemberPresentation({ ...temporary, expiresAt: 'not-a-date' }, now)).toBe(false);
  });
});
