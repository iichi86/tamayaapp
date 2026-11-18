import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createMemberQr, createStableMemberQr, QR_TTL_MS, readMemberQr } from '../src/qr.js';

const secret = 'qr-unit-test-secret-at-least-32-characters';
const member = { storeId: 'test-store', memberId: 'test-member' };
const now = new Date('2026-11-18T00:00:00.000Z');
function signed(prefix: string, payload: object): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${prefix}${encoded}.${createHmac('sha256', secret).update(`${prefix}${encoded}`).digest('base64url')}`;
}
function payload(qr: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(qr.split('.')[1], 'base64url').toString('utf8'));
}

describe('member QR formats and signature boundary', () => {
  it('keeps the same member card over time without timestamps or personal profile data', () => {
    const first = createStableMemberQr(member, secret);
    expect(first).toEqual(createStableMemberQr({ memberId: member.memberId, storeId: member.storeId }, secret));
    expect(first).toMatchObject({ expiresAt: null, kind: 'member' });
    expect(payload(first.qr)).toEqual({ version: 2, purpose: 'member-card', ...member });
    for (const clock of [now, new Date('2036-11-18T00:00:00.000Z')]) {
      expect(readMemberQr(first.qr, member.storeId, secret, clock)).toEqual(member);
    }
  });

  it('separates members, stores and signing keys', () => {
    const card = createStableMemberQr(member, secret);
    expect(createStableMemberQr({ ...member, memberId: 'another-member' }, secret).qr).not.toBe(card.qr);
    expect(createStableMemberQr({ ...member, storeId: 'another-store' }, secret).qr).not.toBe(card.qr);
    expect(createStableMemberQr(member, `${secret}-rotated`).qr).not.toBe(card.qr);
    expect(() => readMemberQr(card.qr, 'another-store', secret, now)).toThrowError(expect.objectContaining({ code: 'INVALID_QR' }));
    expect(() => readMemberQr(card.qr, member.storeId, `${secret}-rotated`, now)).toThrowError(expect.objectContaining({ code: 'INVALID_QR' }));
  });

  it('rejects signature tampering, unsigned tokens and changing only a format prefix', () => {
    const card = createStableMemberQr(member, secret);
    const [prefix, encoded, mac] = card.qr.split('.');
    const altered = Buffer.from(JSON.stringify({ ...payload(card.qr), memberId: 'forged-member' })).toString('base64url');
    for (const qr of [
      `${prefix}.${altered}.${mac}`, `${prefix}.${encoded}.A${mac.slice(1)}`,
      `${prefix}.${encoded}`, card.qr.replace(':v2.', ':v1.'),
      createMemberQr(member, secret, now).qr.replace(':v1.', ':v2.'),
      card.qr.replace(':v2.', ':v3.'), 'tamaya-demo:v1:member_demo',
    ]) expect(() => readMemberQr(qr, member.storeId, secret, now)).toThrowError(expect.objectContaining({ code: 'INVALID_QR' }));
  });

  it('rejects even correctly signed cards for the wrong purpose, version, or identity shape', () => {
    const valid = { version: 2, purpose: 'member-card', ...member };
    for (const value of [
      { ...valid, purpose: 'login' }, { ...valid, version: 1 }, { ...valid, version: undefined },
      { ...valid, memberId: '' }, { ...valid, memberId: 'a'.repeat(129) },
      { ...valid, storeId: 'another-store' }, { ...valid, expiresAt: 9999999999999 },
    ]) expect(() => readMemberQr(signed('tamaya-member:v2.', value), member.storeId, secret, now)).toThrowError(expect.objectContaining({ code: 'INVALID_QR' }));
  });

  it('continues issuing fresh temporary v1 tokens and expires them exactly at two minutes', () => {
    const first = createMemberQr(member, secret, now);
    expect(first.qr).toMatch(/^tamaya-member:v1\./);
    expect(first.qr).not.toBe(createMemberQr(member, secret, now).qr);
    expect(Object.keys(first).sort()).toEqual(['expiresAt', 'qr']);
    expect(first.expiresAt).toBe(new Date(now.getTime() + QR_TTL_MS).toISOString());
    expect(readMemberQr(first.qr, member.storeId, secret, new Date(now.getTime() + QR_TTL_MS - 1))).toEqual(member);
    for (const clock of [new Date(now.getTime() - 1), new Date(now.getTime() + QR_TTL_MS), new Date('2036-11-18T00:00:00.000Z')]) {
      expect(() => readMemberQr(first.qr, member.storeId, secret, clock)).toThrowError(expect.objectContaining({ code: 'INVALID_QR' }));
    }
  });
});
