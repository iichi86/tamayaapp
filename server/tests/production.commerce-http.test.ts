import { createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StoreInfo } from '../../shared/contracts.js';
import type { CheckoutSession, PickupReservation, RequestPickupReservation } from '../../shared/commerce.js';
import { createProductionApp } from '../src/production/app.js';
import type { CommerceRuntimeOptions } from '../src/production/commerceRoutes.js';
import {
  createKomojuPaymentGateway, disabledPaymentGateway, type PaymentGateway, type VerifiedPaymentEvent,
} from '../src/production/paymentGateway.js';
import type { PreparedCheckout } from '../src/production/commerceDatabase.js';
import type { ProductionDatabasePort, ProductionIdentity, ProductionVerifier } from '../src/production/types.js';
import { DomainError } from '../src/types.js';

// HTTP contract tests: the repository is explicit and in-memory. SQL isolation,
// transactions, expiry and replay semantics are covered by production.commerce.test.ts.
const actor: ProductionIdentity = { uid: 'fixture-member', projectId: 'fixture-project', emailVerified: true, authTime: 1_800_000_000 };
const instant = '2026-12-07T03:00:00.000Z';
const offerId = '11111111-1111-4111-8111-111111111111';
const reservationId = '22222222-2222-4222-8222-222222222222';
const installationId = '33333333-3333-4333-8333-333333333333';
const attemptId = '44444444-4444-4444-8444-444444444444';
const leaseId = '55555555-5555-4555-8555-555555555555';
const base = '/v1/stores/tamaya/commerce';
const memberPath = base + '/me/reservations';
const checkoutPath = memberPath + '/' + reservationId + '/checkout';
const webhookPath = base + '/payments/webhook';
const returnOrigin = 'https://shop.example.invalid';
const headers = { authorization: 'Bearer fixture-token', 'idempotency-key': 'fixture-action-001' };
const requestBody: RequestPickupReservation = {
  offerId, expectedOfferVersion: 1, quantity: 2, desiredPickupAt: '2026-12-07T06:00:00.000Z', note: '取り置き希望',
};
const offerBody = { name: '季節のお菓子', description: '店頭お渡し', priceYen: 600, published: true };
const session: CheckoutSession = {
  id: 'session-fixture', url: 'https://komoju.com/s/session-fixture', expiresAt: '2026-12-07T03:15:00.000Z',
};
const prepared: Exclude<PreparedCheckout, { existing: CheckoutSession }> = {
  attemptId, leaseId, reservationId, amountYen: 1200, expiresAt: session.expiresAt, idempotencyKey: attemptId,
};
const reservation: PickupReservation = {
  id: reservationId, offerId, productName: offerBody.name, unitPriceYen: 600, quantity: 2, totalAmountYen: 1200,
  desiredPickupAt: requestBody.desiredPickupAt, note: requestBody.note, status: 'requested', version: 1,
  createdAt: instant, updatedAt: instant, paymentExpiresAt: null, paidAt: null, customer: null,
};
const event: VerifiedPaymentEvent = {
  provider: 'fixture', eventId: 'event-fixture', reservationId, storeId: 'tamaya', sessionId: session.id,
  status: 'paid', amountYen: 1200, currency: 'JPY', occurredAt: instant, attemptId, method: 'card',
};
const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); });

async function setup(input: { runtime?: boolean; ready?: boolean; staff?: boolean; commerce?: Partial<CommerceRuntimeOptions> } = {}) {
  const db: ProductionDatabasePort = {
    getStore: vi.fn(async () => ({ id: 'tamaya', name: 'むさしの玉屋' } as StoreInfo)),
    amountlessStampReady: vi.fn(async () => true), getMe: vi.fn(async () => ({ member: null, staff: null })),
    getStaff: vi.fn(async () => input.staff ? { uid: actor.uid, role: 'staff' as const, active: true } : null),
    register: vi.fn(), updateNickname: vi.fn(), getMember: vi.fn(), listMembers: vi.fn(async () => []),
    grantStamp: vi.fn(), grantVisitStamp: vi.fn(), redeemCoupon: vi.fn(),
    listNotices: vi.fn(async () => []), saveNotice: vi.fn(), deleteNotice: vi.fn(), stats: vi.fn(),
    listStaff: vi.fn(async () => []), setStaff: vi.fn(), audit: vi.fn(async () => []), requestDeletion: vi.fn(),
    pendingDeletions: vi.fn(async () => []), deletionStatus: vi.fn(async () => 'completed' as const), completeDeletion: vi.fn(), close: vi.fn(),
  };
  type Repository = CommerceRuntimeOptions['db'];
  const commerceDb = {
    schemaReady: vi.fn<Repository['schemaReady']>(async () => input.ready !== false),
    listOffers: vi.fn<Repository['listOffers']>(async () => [{ ...offerBody, id: offerId, version: 1, updatedAt: instant }]),
    saveOffer: vi.fn<Repository['saveOffer']>(async () => ({ ...offerBody, id: offerId, version: 1, updatedAt: instant })),
    requestReservation: vi.fn<Repository['requestReservation']>(async () => reservation),
    listReservations: vi.fn<Repository['listReservations']>(async () => [reservation]),
    decideReservation: vi.fn<Repository['decideReservation']>(async () => ({ ...reservation, status: 'awaiting_payment', version: 2 })),
    collectReservation: vi.fn<Repository['collectReservation']>(async () => ({ ...reservation, status: 'collected', version: 3 })),
    prepareCheckout: vi.fn<Repository['prepareCheckout']>(async () => prepared),
    attachCheckout: vi.fn<Repository['attachCheckout']>(async () => session),
    markCheckoutUnknown: vi.fn<Repository['markCheckoutUnknown']>(async () => {}),
    applyPaymentEvent: vi.fn<Repository['applyPaymentEvent']>(async () => ({ processed: true })),
    registerPushDevice: vi.fn<Repository['registerPushDevice']>(async () => ({ registered: true })),
    unregisterPushDevice: vi.fn<Repository['unregisterPushDevice']>(async () => ({ removed: true })),
    announceTimeSale: vi.fn<Repository['announceTimeSale']>(async () => ({ id: 'sale-fixture', queued: true, recipients: 2 })),
  } satisfies Repository;
  const gateway = {
    provider: 'fixture', ready: true, methods: ['card', 'paypay'] as const,
    createCheckout: vi.fn<PaymentGateway['createCheckout']>(async () => session),
    verifyWebhook: vi.fn<PaymentGateway['verifyWebhook']>(async () => event),
  } satisfies PaymentGateway;
  const verifier: ProductionVerifier = { verify: vi.fn(async () => actor), deleteUser: vi.fn(), verifyStaffUid: vi.fn() };
  const onQueued = vi.fn(async () => {});
  const commerce: CommerceRuntimeOptions = {
    db: commerceDb, gateway, reservationsEnabled: true, pushEnabled: true, returnOrigin, onQueued, ...input.commerce,
  };
  const app = await createProductionApp({
    db, verifier, storeId: 'tamaya', projectId: actor.projectId, qrSecret: 'fixture-qr-secret-with-at-least-32-characters',
    allowedOrigins: ['https://customer.example.invalid'], commerce: input.runtime === false ? undefined : commerce,
  });
  apps.push(app);
  return { app, db, commerceDb, verifier, gateway, onQueued };
}

describe('commerce HTTP feature gates', () => {
  it.each([
    ['runtime absent', { runtime: false }],
    ['migration absent', { ready: false }],
    ['reservations off', { commerce: { reservationsEnabled: false } }],
    ['merchant absent', { commerce: { gateway: disabledPaymentGateway() } }],
    ['return origin absent', { commerce: { returnOrigin: undefined } }],
    ['insecure return origin', { commerce: { returnOrigin: 'http://shop.example.invalid' } }],
    ['return path injected', { commerce: { returnOrigin: returnOrigin + '/redirect' } }],
    ['return credentials injected', { commerce: { returnOrigin: 'https://user:pass@shop.example.invalid' } }],
  ] as const)('keeps orders and checkout closed when %s', async (_name, input) => {
    const { app, commerceDb, gateway } = await setup(input);
    const capabilities = (await app.inject({ url: base + '/capabilities' })).json();
    expect(capabilities.reservationsEnabled).toBe(false);
    expect(capabilities.unavailableReason).toBeTruthy();
    for (const [url, payload] of [[memberPath, requestBody], [checkoutPath, { method: 'card' }]] as const) {
      const response = await app.inject({ method: 'POST', url, headers, payload });
      expect(response.statusCode).toBe(503);
      expect(response.json().error.code).toBe('COMMERCE_NOT_READY');
    }
    expect(commerceDb.requestReservation).not.toHaveBeenCalled();
    expect(commerceDb.prepareCheckout).not.toHaveBeenCalled();
    expect(gateway.createCheckout).not.toHaveBeenCalled();
  });

  it('reports missing migration without breaking existing member and health routes', async () => {
    const { app, commerceDb, db } = await setup({ ready: false });
    const capabilities = (await app.inject({ url: base + '/capabilities' })).json();
    expect(capabilities).toMatchObject({ schemaReady: false, paymentsReady: false, pushEnabled: false, paymentMethods: [] });
    expect((await app.inject({ url: base + '/offers' })).statusCode).toBe(503);
    expect((await app.inject({ url: memberPath, headers })).statusCode).toBe(503);
    expect((await app.inject({ url: '/health' })).statusCode).toBe(200);
    expect((await app.inject({ url: '/v1/stores/tamaya/me', headers })).statusCode).toBe(200);
    expect(db.getMe).toHaveBeenCalledWith('tamaya', actor);
    expect(commerceDb.listOffers).not.toHaveBeenCalled();
    expect(commerceDb.listReservations).not.toHaveBeenCalled();
  });
});

describe('commerce HTTP authorization and validated inputs', () => {
  it('rejects a different store before verifying identity or using commerce data', async () => {
    const { app, verifier, commerceDb, gateway } = await setup({ staff: true });
    for (const [method, url, payload] of [
      ['GET', base + '/capabilities', undefined], ['GET', base + '/offers', undefined],
      ['GET', memberPath, undefined], ['POST', memberPath, requestBody],
      ['POST', checkoutPath, { method: 'card' }], ['POST', webhookPath, { event: 'fake' }],
      ['POST', base + '/staff/time-sales', { title: 'ご案内', body: '本日のお知らせ' }],
    ] as const) {
      const response = await app.inject({ method, url: url.replace('/stores/tamaya/', '/stores/another-store/'), headers, payload });
      expect(response.statusCode).toBe(404);
      expect(response.json().error.code).toBe('STORE_NOT_FOUND');
    }
    expect(verifier.verify).not.toHaveBeenCalled();
    expect(commerceDb.schemaReady).not.toHaveBeenCalled();
    expect(gateway.verifyWebhook).not.toHaveBeenCalled();
  });

  it.each([
    ['GET', '/staff/offers', undefined], ['POST', '/staff/offers', offerBody],
    ['PUT', '/staff/offers/' + offerId, { ...offerBody, expectedVersion: 1 }],
    ['GET', '/staff/reservations', undefined],
    ['POST', '/staff/reservations/' + reservationId + '/decision', { decision: 'approve', expectedVersion: 1 }],
    ['POST', '/staff/reservations/' + reservationId + '/collect', { expectedVersion: 1 }],
    ['POST', '/staff/time-sales', { title: 'ご案内', body: '本日のお知らせ' }],
  ] as const)('requires live staff authority for %s %s', async (method, suffix, payload) => {
    const { app, commerceDb, db, onQueued } = await setup();
    const response = await app.inject({ method, url: base + suffix, headers, payload });
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('FORBIDDEN');
    expect(db.getStaff).toHaveBeenCalledWith('tamaya', actor);
    for (const method of ['listOffers', 'saveOffer', 'listReservations', 'decideReservation', 'collectReservation', 'announceTimeSale'] as const) {
      expect(commerceDb[method]).not.toHaveBeenCalled();
    }
    expect(onQueued).not.toHaveBeenCalled();
  });

  it('requires verified identity from this Firebase project for member data', async () => {
    const { app, verifier, commerceDb } = await setup();
    expect((await app.inject({ url: memberPath })).statusCode).toBe(401);
    vi.mocked(verifier.verify).mockResolvedValue({ ...actor, projectId: 'another-project' });
    expect((await app.inject({ url: memberPath, headers })).statusCode).toBe(401);
    vi.mocked(verifier.verify).mockResolvedValue({ ...actor, emailVerified: false });
    const response = await app.inject({ url: memberPath, headers });
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('EMAIL_NOT_VERIFIED');
    expect(commerceDb.listReservations).not.toHaveBeenCalled();
  });

  it.each([
    ['POST', '/me/reservations', { ...requestBody, totalAmountYen: 1 }],
    ['POST', '/me/reservations', { ...requestBody, memberId: 'another-customer' }],
    ['POST', '/me/reservations', { ...requestBody, quantity: '2' }],
    ['POST', '/me/reservations', { ...requestBody, quantity: 0 }],
    ['POST', '/me/reservations', { ...requestBody, quantity: 100 }],
    ['POST', '/me/reservations', { ...requestBody, offerId: 'not-a-uuid' }],
    ['POST', '/me/reservations/' + reservationId + '/checkout', { method: 'card', paid: true }],
    ['POST', '/me/reservations/' + reservationId + '/checkout', { method: 'card', amountYen: 1 }],
    ['POST', '/me/reservations/' + reservationId + '/checkout', { method: 'card', returnUrl: 'https://evil.example.invalid' }],
    ['POST', '/me/reservations/' + reservationId + '/checkout', { method: 'cash' }],
    ['POST', '/staff/offers', { ...offerBody, priceYen: 1.5 }],
    ['POST', '/staff/offers', { ...offerBody, priceYen: -1 }],
    ['POST', '/staff/offers', { ...offerBody, storeId: 'another-store' }],
    ['POST', '/staff/reservations/' + reservationId + '/decision', { decision: 'approve', expectedVersion: 1, totalAmountYen: 1 }],
    ['PUT', '/me/push-devices', { installationId, token: 'ExponentPushToken[fixture]', platform: 'ios', bookingUpdates: true, marketing: false, uid: 'another-user' }],
    ['POST', '/staff/time-sales', { title: 'ご案内', body: '本日のお知らせ', tokens: ['arbitrary-device'] }],
  ] as const)('rejects body tampering in %s %s: %j', async (method, suffix, payload) => {
    const { app, commerceDb, gateway } = await setup({ staff: true });
    const response = await app.inject({ method, url: base + suffix, headers, payload });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('INVALID_REQUEST');
    expect(commerceDb.requestReservation).not.toHaveBeenCalled();
    expect(commerceDb.prepareCheckout).not.toHaveBeenCalled();
    expect(commerceDb.saveOffer).not.toHaveBeenCalled();
    expect(commerceDb.decideReservation).not.toHaveBeenCalled();
    expect(commerceDb.registerPushDevice).not.toHaveBeenCalled();
    expect(commerceDb.announceTimeSale).not.toHaveBeenCalled();
    expect(gateway.createCheckout).not.toHaveBeenCalled();
  });

  it('requires an operation key and forwards only authenticated input and a stable fingerprint', async () => {
    const { app, commerceDb, onQueued } = await setup();
    const response = await app.inject({ method: 'POST', url: memberPath, headers: { authorization: headers.authorization }, payload: requestBody });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect(commerceDb.requestReservation).not.toHaveBeenCalled();
    expect(onQueued).not.toHaveBeenCalled();
    expect((await app.inject({ method: 'POST', url: memberPath, headers, payload: requestBody })).statusCode).toBe(200);
    const first = commerceDb.requestReservation.mock.calls[0];
    expect(first).toEqual(['tamaya', requestBody, { actor, idempotencyKey: headers['idempotency-key'], fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) }]);
    const reversed = Object.fromEntries(Object.entries(requestBody).reverse());
    await app.inject({ method: 'POST', url: memberPath, headers, payload: reversed });
    expect(commerceDb.requestReservation.mock.calls[1][2].fingerprint).toBe(first[2].fingerprint);
    await app.inject({ method: 'POST', url: memberPath, headers, payload: { ...requestBody, quantity: 3 } });
    expect(commerceDb.requestReservation.mock.calls[2][2].fingerprint).not.toBe(first[2].fingerprint);
  });
});

describe('commerce HTTP checkout boundaries', () => {
  it('propagates the repository refusal before attempting a payment for an unapproved reservation', async () => {
    const { app, commerceDb, gateway } = await setup();
    commerceDb.prepareCheckout.mockRejectedValue(new DomainError('RESERVATION_NOT_PAYABLE', 409, '店舗の確認前です。'));
    const response = await app.inject({ method: 'POST', url: checkoutPath, headers, payload: { method: 'card' } });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe('RESERVATION_NOT_PAYABLE');
    expect(gateway.createCheckout).not.toHaveBeenCalled();
    expect(commerceDb.attachCheckout).not.toHaveBeenCalled();
    expect(commerceDb.markCheckoutUnknown).not.toHaveBeenCalled();
  });

  it('uses only the saved server quote, attempt and configured return origin when creating checkout', async () => {
    const { app, commerceDb, gateway } = await setup();
    const response = await app.inject({ method: 'POST', url: checkoutPath, headers: { ...headers, host: 'evil.example.invalid' }, payload: { method: 'paypay' } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(session);
    expect(commerceDb.prepareCheckout).toHaveBeenCalledWith('tamaya', reservationId, 'paypay', expect.objectContaining({ actor }), 'fixture');
    expect(gateway.createCheckout).toHaveBeenCalledWith({
      reservationId, storeId: 'tamaya', amountYen: 1200, method: 'paypay', returnUrl: returnOrigin + '/payments/return',
      expiresAt: session.expiresAt, idempotencyKey: attemptId,
    });
    expect(commerceDb.attachCheckout).toHaveBeenCalledWith('tamaya', attemptId, leaseId, session, 'fixture');
  });

  it('returns an existing persisted session without creating a second provider session', async () => {
    const { app, commerceDb, gateway } = await setup();
    commerceDb.prepareCheckout.mockResolvedValue({ existing: session });
    const response = await app.inject({ method: 'POST', url: checkoutPath, headers, payload: { method: 'card' } });
    expect(response.json()).toEqual(session);
    expect(gateway.createCheckout).not.toHaveBeenCalled();
    expect(commerceDb.attachCheckout).not.toHaveBeenCalled();
  });

  it('records an unknown provider result and never retries checkout within the HTTP request', async () => {
    const { app, commerceDb, gateway } = await setup();
    gateway.createCheckout.mockRejectedValue(new DomainError('PAYMENT_RESULT_UNKNOWN', 503, '確認中です。'));
    const response = await app.inject({ method: 'POST', url: checkoutPath, headers, payload: { method: 'card' } });
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('PAYMENT_RESULT_UNKNOWN');
    expect(gateway.createCheckout).toHaveBeenCalledTimes(1);
    expect(commerceDb.markCheckoutUnknown).toHaveBeenCalledWith('tamaya', attemptId, leaseId);
    expect(commerceDb.attachCheckout).not.toHaveBeenCalled();
  });

  it('serves a fixed safe return page and never considers a client return proof of payment', async () => {
    const { app, commerceDb, gateway } = await setup();
    const query = new URLSearchParams({ paid: 'true', status: 'paid', reservationId, return_url: 'https://evil.example.invalid', name: '<script>alert(1)</script>' });
    const response = await app.inject({ url: '/payments/return?' + query.toString() });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['content-security-policy']).toContain("default-src 'none'");
    expect(response.headers.location).toBeUndefined();
    expect(response.body).toContain('この画面だけではお支払いの完了は確定しません');
    expect(response.body).toContain('href="tamaya-members://pickup"');
    expect(response.body).not.toContain('evil.example.invalid');
    expect(response.body).not.toContain('<script>');
    expect(response.body).not.toContain(reservationId);
    expect(commerceDb.applyPaymentEvent).not.toHaveBeenCalled();
    expect(commerceDb.prepareCheckout).not.toHaveBeenCalled();
    expect(gateway.verifyWebhook).not.toHaveBeenCalled();
  });
});

describe('commerce HTTP webhook parser, signature and provider boundary', () => {
  const webhookSecret = 'webhook-fixture-not-a-real-secret';
  const secretKey = 'merchant-fixture-not-a-real-key';
  const canonicalPayment = () => ({
    id: 'payment-fixture', resource: 'payment', status: 'captured', amount: 1200, tax: 0, total: 1200,
    currency: 'JPY', amount_refunded: 0, captured_at: instant, session: session.id, external_order_num: reservationId,
    payment_details: { type: 'credit_card' },
  });
  const canonicalSession = () => ({
    id: session.id, resource: 'session', mode: 'payment', amount: 1200, currency: 'JPY', status: 'completed', expired: false,
    session_url: session.url, return_url: returnOrigin + '/payments/return',
    metadata: { integration: 'tamaya_pickup_v1', reservation_id: reservationId, store_id: 'tamaya', attempt_id: attemptId, method: 'card' },
    payment: canonicalPayment(),
  });
  const signedBody = () => Buffer.from(JSON.stringify({
    id: 'event-fixture', resource: 'event', type: 'payment.captured', created_at: instant,
    data: canonicalPayment(), description: '署名対象の日本語・空白',
  }, null, 2) + '\n', 'utf8');
  const signature = (body: Uint8Array) => createHmac('sha256', webhookSecret).update(body).digest('hex');
  const realGateway = (fetchImpl: typeof fetch) => createKomojuPaymentGateway({
    secretKey, webhookSecret, returnOrigin, approvedMethods: ['card'], liveApproved: true, fetchImpl,
    now: () => new Date(instant),
  });

  it('preserves signed UTF-8 bytes through Fastify and verifies canonical provider data before DB application', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify(canonicalSession()), { headers: { 'content-type': 'application/json' } }));
    const gateway = realGateway(fetcher);
    const verify = vi.spyOn({ verify: gateway.verifyWebhook }, 'verify');
    const { app, commerceDb } = await setup({ commerce: { gateway: { ...gateway, verifyWebhook: verify } } });
    const body = signedBody();
    const response = await app.inject({ method: 'POST', url: webhookPath, headers: { 'content-type': 'application/json; charset=utf-8', 'x-komoju-signature': signature(body) }, payload: body });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ received: true, processed: true });
    expect(Buffer.isBuffer(verify.mock.calls[0][0])).toBe(true);
    expect(Buffer.from(verify.mock.calls[0][0])).toEqual(body);
    expect(fetcher).toHaveBeenCalledWith('https://komoju.com/api/v1/sessions/' + session.id, expect.objectContaining({
      method: 'GET', redirect: 'error', headers: expect.objectContaining({ authorization: 'Basic ' + Buffer.from(secretKey + ':').toString('base64') }),
    }));
    expect(commerceDb.applyPaymentEvent).toHaveBeenCalledWith({ ...event, provider: 'komoju' });
  });

  it('rejects a normalized body bearing the original signature before canonical fetch or DB changes', async () => {
    const fetcher = vi.fn();
    const { app, commerceDb } = await setup({ commerce: { gateway: realGateway(fetcher) } });
    const body = signedBody();
    const normalized = JSON.stringify(JSON.parse(body.toString('utf8')));
    const response = await app.inject({ method: 'POST', url: webhookPath, headers: { 'content-type': 'application/json', 'x-komoju-signature': signature(body) }, payload: normalized });
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe('PAYMENT_SIGNATURE_INVALID');
    expect(fetcher).not.toHaveBeenCalled();
    expect(commerceDb.applyPaymentEvent).not.toHaveBeenCalled();
  });

  it('does not apply a signed event when canonical captured data disagrees', async () => {
    const canonical = canonicalSession(); canonical.payment.total = 1;
    const fetcher = vi.fn(async () => new Response(JSON.stringify(canonical), { headers: { 'content-type': 'application/json' } }));
    const { app, commerceDb } = await setup({ commerce: { gateway: realGateway(fetcher) } });
    const body = signedBody();
    const response = await app.inject({ method: 'POST', url: webhookPath, headers: { 'content-type': 'application/json', 'x-komoju-signature': signature(body) }, payload: body });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('INVALID_PAYMENT_EVENT');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(commerceDb.applyPaymentEvent).not.toHaveBeenCalled();
  });

  it.each([{ storeId: 'another-store' }, { provider: 'another-provider' }])('rejects a verified event targeting a different deployment %j', async change => {
    const { app, commerceDb, gateway } = await setup();
    gateway.verifyWebhook.mockResolvedValue({ ...event, ...change });
    const response = await app.inject({ method: 'POST', url: webhookPath, headers: { 'content-type': 'application/json' }, payload: '{}' });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('PAYMENT_MISMATCH');
    expect(commerceDb.applyPaymentEvent).not.toHaveBeenCalled();
  });

  it('acknowledges an unrelated signed event without treating it as a completed payment', async () => {
    const { app, commerceDb, gateway, onQueued } = await setup();
    gateway.verifyWebhook.mockResolvedValue(null);
    const response = await app.inject({ method: 'POST', url: webhookPath, headers: { 'content-type': 'application/json' }, payload: '{}' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ received: true, processed: false });
    expect(commerceDb.applyPaymentEvent).not.toHaveBeenCalled();
    expect(onQueued).not.toHaveBeenCalled();
  });

  it('keeps webhook buffer parsing isolated from ordinary JSON routes and retains CORS/security headers', async () => {
    const { app, commerceDb } = await setup();
    const origin = 'https://customer.example.invalid';
    const preflight = await app.inject({ method: 'OPTIONS', url: memberPath, headers: {
      origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'Authorization, Content-Type, Idempotency-Key',
    } });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe(origin);
    expect(preflight.headers['access-control-allow-headers']).toContain('Idempotency-Key');
    const response = await app.inject({ method: 'POST', url: memberPath, headers: { ...headers, origin }, payload: requestBody });
    expect(response.statusCode).toBe(200);
    expect(commerceDb.requestReservation.mock.calls[0][1]).toEqual(requestBody);
    expect(Buffer.isBuffer(commerceDb.requestReservation.mock.calls[0][1])).toBe(false);
    expect(response.headers['access-control-allow-origin']).toBe(origin);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['cache-control']).toBe('no-store');
    const untrusted = await app.inject({ url: base + '/offers', headers: { origin: 'https://evil.example.invalid' } });
    expect(untrusted.headers['access-control-allow-origin']).toBeUndefined();
    const malformed = await app.inject({ method: 'POST', url: memberPath, headers: { ...headers, 'content-type': 'application/json' }, payload: '{broken' });
    expect(malformed.statusCode).toBe(400);
  });

  it('bounds raw webhook size and rejects a non-JSON event before verification', async () => {
    const { app, commerceDb, gateway } = await setup();
    const oversized = await app.inject({ method: 'POST', url: webhookPath, headers: { 'content-type': 'application/json' }, payload: 'x'.repeat(128 * 1024 + 1) });
    expect(oversized.statusCode).toBe(413);
    const text = await app.inject({ method: 'POST', url: webhookPath, headers: { 'content-type': 'text/plain' }, payload: '{}' });
    expect(text.statusCode).toBe(400);
    expect(gateway.verifyWebhook).not.toHaveBeenCalled();
    expect(commerceDb.applyPaymentEvent).not.toHaveBeenCalled();
  });
});

describe('commerce HTTP push readiness', () => {
  it('does not claim success or queue a time sale when push is unconfigured', async () => {
    const { app, commerceDb, onQueued } = await setup({ staff: true, commerce: { pushEnabled: false } });
    expect((await app.inject({ url: base + '/capabilities' })).json().pushEnabled).toBe(false);
    const response = await app.inject({ method: 'POST', url: base + '/staff/time-sales', headers, payload: { title: '本日のお知らせ', body: '店頭へお越しください。' } });
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('PUSH_NOT_CONFIGURED');
    expect(commerceDb.announceTimeSale).not.toHaveBeenCalled();
    expect(onQueued).not.toHaveBeenCalled();
    // Emergency/off mode still permits a signed-in member to withdraw consent.
    expect((await app.inject({ method: 'DELETE', url: base + '/me/push-devices/' + installationId, headers })).statusCode).toBe(200);
    expect(commerceDb.unregisterPushDevice).toHaveBeenCalledWith('tamaya', installationId, expect.objectContaining({ actor }));
  });

  it('reports queuing without claiming delivery and keeps jobs durable when worker wake-up fails', async () => {
    const onQueued = vi.fn(async () => { throw new Error('fixture worker unavailable'); });
    const { app, commerceDb } = await setup({ staff: true, commerce: { onQueued } });
    commerceDb.announceTimeSale.mockResolvedValue({ id: 'sale-fixture', queued: true, recipients: 2 });
    const response = await app.inject({ method: 'POST', url: base + '/staff/time-sales', headers, payload: { title: '本日のお知らせ', body: '店頭へお越しください。' } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ id: 'sale-fixture', queued: true, recipients: 2 });
    expect(response.json()).not.toHaveProperty('delivered');
    expect(response.json()).not.toHaveProperty('sent');
    expect(onQueued).toHaveBeenCalledTimes(1);
  });
});
