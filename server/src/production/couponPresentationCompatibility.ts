import type { FastifyInstance } from 'fastify';
import { COUPON_PRESENTATION_HEADER, COUPON_PRESENTATION_VERSION } from '../../../shared/signupReward.js';

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const signupCoupon = (value: unknown): boolean => record(value) && value.source === 'signup'
  && typeof value.id === 'string' && record(value.benefit);

/** Older apps require finite expiry dates and must not label a signup ticket as a stamp reward. */
export function legacyCouponPayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.filter(item => !signupCoupon(item)).map(legacyCouponPayload);
  if (!record(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    key === 'coupon' && signupCoupon(item) ? null : legacyCouponPayload(item),
  ]));
}

function hasCouponPayload(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasCouponPayload);
  if (!record(value)) return false;
  return (Array.isArray(value.coupons) || Object.hasOwn(value, 'coupon')) || Object.values(value).some(hasCouponPayload);
}

/** Presentation negotiation never changes authentication, stored grants or redemption authority. */
export function registerCouponPresentationCompatibility(app: FastifyInstance): void {
  app.addHook('preSerialization', (request, reply, payload, done) => {
    if (!hasCouponPayload(payload)) { done(null, payload); return; }
    const previous = reply.getHeader('vary');
    const values = (Array.isArray(previous) ? previous.join(',') : String(previous ?? '')).split(',').map(value => value.trim()).filter(Boolean);
    if (!values.includes('*') && !values.some(value => value.toLowerCase() === COUPON_PRESENTATION_HEADER)) values.push(COUPON_PRESENTATION_HEADER);
    reply.header('Vary', values.join(', '));
    done(null, request.headers[COUPON_PRESENTATION_HEADER] === COUPON_PRESENTATION_VERSION ? payload : legacyCouponPayload(payload));
  });
}
