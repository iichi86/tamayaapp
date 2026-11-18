import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { DomainError } from './types.js';

const PREFIX = 'tamaya-member:v1.';
const STABLE_PREFIX = 'tamaya-member:v2.';
export const QR_TTL_MS = 2 * 60 * 1000;

interface Presentation {
  purpose: 'member-presentation';
  storeId: string;
  memberId: string;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
}

interface MemberCard {
  version: 2;
  purpose: 'member-card';
  storeId: string;
  memberId: string;
}

function invalidQr(): DomainError {
  return new DomainError('INVALID_QR', 400, '会員QRが無効か期限切れです。お客様の会員証を開き直してください。');
}

function signature(encoded: string, secret: string, prefix = PREFIX): Buffer {
  return createHmac('sha256', secret).update(`${prefix}${encoded}`).digest();
}

/** A signed member identifier, never a login or permission to grant/redeem rewards.
 * Its value stays fixed while the store, member ID and signing key stay unchanged.
 * Live member/staff checks remain mandatory when staff resolve this card.
 */
export function createStableMemberQr(
  member: { storeId: string; memberId: string },
  secret: string,
): { qr: string; expiresAt: null; kind: 'member' } {
  const payload: MemberCard = {
    version: 2, purpose: 'member-card', storeId: member.storeId, memberId: member.memberId,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return {
    qr: `${STABLE_PREFIX}${encoded}.${signature(encoded, secret, STABLE_PREFIX).toString('base64url')}`,
    expiresAt: null,
    kind: 'member',
  };
}

export function createMemberQr(
  member: { storeId: string; memberId: string },
  secret: string,
  now: Date = new Date(),
): { qr: string; expiresAt: string } {
  const issuedAt = now.getTime();
  if (!Number.isFinite(issuedAt)) throw new Error('Invalid server clock');
  const payload: Presentation = {
    purpose: 'member-presentation', ...member,
    issuedAt, expiresAt: issuedAt + QR_TTL_MS, nonce: randomUUID(),
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return {
    qr: `${PREFIX}${encoded}.${signature(encoded, secret).toString('base64url')}`,
    expiresAt: new Date(payload.expiresAt).toISOString(),
  };
}

export function readMemberQr(qr: string, expectedStoreId: string, secret: string, now: Date = new Date()): { storeId: string; memberId: string } {
  try {
    if (typeof qr !== 'string' || qr.length > 2048) throw invalidQr();
    const prefix = qr.startsWith(STABLE_PREFIX) ? STABLE_PREFIX : qr.startsWith(PREFIX) ? PREFIX : null;
    if (!prefix) throw invalidQr();
    const parts = qr.slice(prefix.length).split('.');
    if (parts.length !== 2 || !parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part))) throw invalidQr();
    const [encoded, supplied] = parts;
    const actual = Buffer.from(supplied, 'base64url');
    const expected = signature(encoded, secret, prefix);
    if (actual.toString('base64url') !== supplied || actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw invalidQr();
    const payload: unknown = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw invalidQr();
    const identity = payload as Partial<MemberCard>;
    if (identity.storeId !== expectedStoreId || typeof identity.memberId !== 'string'
      || !identity.memberId || identity.memberId.length > 128) throw invalidQr();
    if (prefix === STABLE_PREFIX) {
      if (identity.version !== 2 || identity.purpose !== 'member-card'
        || Object.keys(payload).length !== 4) throw invalidQr();
      return { storeId: expectedStoreId, memberId: identity.memberId };
    }
    const value = payload as Partial<Presentation>;
    const time = now.getTime();
    if (value.purpose !== 'member-presentation'
      || typeof value.nonce !== 'string' || value.nonce.length !== 36
      || !Number.isFinite(time) || typeof value.issuedAt !== 'number' || typeof value.expiresAt !== 'number'
      || !Number.isSafeInteger(value.issuedAt) || !Number.isSafeInteger(value.expiresAt)
      || value.expiresAt - value.issuedAt !== QR_TTL_MS || value.issuedAt > time || value.expiresAt <= time) {
      throw invalidQr();
    }
    return { storeId: expectedStoreId, memberId: identity.memberId };
  } catch {
    throw invalidQr();
  }
}
