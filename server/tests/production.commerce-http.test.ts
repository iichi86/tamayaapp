import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StoreInfo } from '../../shared/contracts.js';
import { PICKUP_POLICY_VERSION, type PickupChatMessage, type PickupReservation, type RequestPickupReservation } from '../../shared/commerce.js';
import { createProductionApp } from '../src/production/app.js';
import type { CommerceRuntimeOptions } from '../src/production/commerceRoutes.js';
import type { ProductionDatabasePort, ProductionIdentity, ProductionVerifier } from '../src/production/types.js';
import { DomainError } from '../src/types.js';

// The repository is explicitly fake. Real DB tests cover normalization,
// ownership, transactions, replay, deletion and contact retention.
const actor: ProductionIdentity = { uid: 'fixture-member', projectId: 'fixture-project', emailVerified: true, authTime: 1_800_000_000 };
const instant = '2026-12-07T03:00:00.000Z';
const offerId = '11111111-1111-4111-8111-111111111111';
const reservationId = '22222222-2222-4222-8222-222222222222';
const installationId = '33333333-3333-4333-8333-333333333333';
const messageId = '44444444-4444-4444-8444-444444444444';
const olderMessageId = '55555555-5555-4555-8555-555555555555';
const base = '/v1/stores/tamaya/commerce';
const memberPath = base + '/me/reservations';
const headers = { authorization: 'Bearer fixture-token', 'idempotency-key': 'fixture-action-001' };
const requestBody: RequestPickupReservation = {
  offerId, expectedOfferVersion: 1, quantity: 2, desiredPickupAt: '2026-12-07T06:00:00.000Z', note: '取り置き希望',
  customerName: '予約テスト会員', customerPhone: '09012345678',
};
const offerBody = { name: '季節のお菓子', description: '店頭お渡し', priceYen: 600, published: true };
const reservation: PickupReservation = {
  id: reservationId, offerId, productName: offerBody.name, unitPriceYen: 600, quantity: 2, totalAmountYen: 1200,
  desiredPickupAt: requestBody.desiredPickupAt, note: requestBody.note,
  customerName: requestBody.customerName, customerPhone: requestBody.customerPhone, status: 'requested', version: 1,
  createdAt: instant, updatedAt: instant, customer: null,
};
const chatMessage: PickupChatMessage = {
  id: messageId, reservationId, sequence: 3, senderRole: 'customer', text: '受取時間の相談です。', createdAt: instant,
};
const chatPath = memberPath + '/' + reservationId + '/messages';
const staffChatPath = base + '/staff/reservations/' + reservationId + '/messages';
const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); });

async function setup(input: { runtime?: boolean; ready?: boolean; chatReady?: boolean; staff?: boolean; lifecycleReady?: boolean; webPushReady?: boolean; commerce?: Partial<CommerceRuntimeOptions> } = {}) {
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
    webPushSchemaReady: vi.fn(async () => input.webPushReady === true),
    schemaReady: vi.fn<Repository['schemaReady']>(async () => input.ready !== false),
    lifecycleSchemaReady: vi.fn(async () => input.lifecycleReady === true),
    getStaffDashboard: vi.fn(async () => ({ now: instant, japanDate: '2026-12-07', counts: { all: 1, requested: 1, approved: 0, today: 1, overdue: 0, held: 0, history: 0 } })),
    listStaffReservationsPage: vi.fn(async () => ({ reservations: [reservation], nextCursor: null, total: 1, now: instant })),
    getStaffReservation: vi.fn(async () => reservation),
    setReservationAutoCancelPaused: vi.fn(async (_store, _id, value) => ({ ...reservation, version: 2, lifecycle: { policyVersion: PICKUP_POLICY_VERSION, autoCancelAt: '2026-12-07T06:30:00.000Z', autoCancelPaused: value.paused, autoCancelPausedAt: value.paused ? instant : null, autoCancelledAt: null } })),
    chatSchemaReady: vi.fn<Repository['chatSchemaReady']>(async () => input.chatReady !== false),
    listOffers: vi.fn<Repository['listOffers']>(async () => [{ ...offerBody, id: offerId, version: 1, updatedAt: instant }]),
    saveOffer: vi.fn<Repository['saveOffer']>(async () => ({ ...offerBody, id: offerId, version: 1, updatedAt: instant })),
    requestReservation: vi.fn<Repository['requestReservation']>(async () => reservation),
    listReservations: vi.fn<Repository['listReservations']>(async () => [reservation]),
    decideReservation: vi.fn<Repository['decideReservation']>(async () => ({ ...reservation, status: 'approved', version: 2 })),
    collectReservation: vi.fn<Repository['collectReservation']>(async () => ({ ...reservation, status: 'collected', version: 3 })),
    listReservationMessages: vi.fn<Repository['listReservationMessages']>(async () => ({ messages: [chatMessage], nextCursor: null, canSend: true })),
    sendReservationMessage: vi.fn<Repository['sendReservationMessage']>(async (_store, _id, text, _mutation, staffView = false) => ({ ...chatMessage, text, senderRole: staffView ? 'staff' : 'customer' })),
    registerPushDevice: vi.fn<Repository['registerPushDevice']>(async () => ({ registered: true })),
    unregisterPushDevice: vi.fn<Repository['unregisterPushDevice']>(async () => ({ removed: true })),
    queuePushTest: vi.fn<Repository['queuePushTest']>(async (_store, _installation, category) => ({ id: messageId, category, state: 'pending', errorCode: null, createdAt: instant, updatedAt: instant })),
    getPushTest: vi.fn<Repository['getPushTest']>(async () => ({ id: messageId, category: 'booking', state: 'accepted', errorCode: null, createdAt: instant, updatedAt: instant })),
    announceTimeSale: vi.fn<Repository['announceTimeSale']>(async () => ({ id: 'sale-fixture', queued: true, recipients: 2 })),
  } satisfies Repository;
  const verifier: ProductionVerifier = { verify: vi.fn(async () => actor), deleteUser: vi.fn(), verifyStaffUid: vi.fn() };
  const onQueued = vi.fn(async () => {});
  const commerce: CommerceRuntimeOptions = { db: commerceDb, reservationsEnabled: true, pushEnabled: true, onQueued, ...input.commerce };
  const app = await createProductionApp({
    db, verifier, storeId: 'tamaya', projectId: actor.projectId, qrSecret: 'fixture-qr-secret-with-at-least-32-characters',
    allowedOrigins: ['https://customer.example.invalid'], commerce: input.runtime === false ? undefined : commerce,
  });
  apps.push(app);
  return { app, db, commerceDb, verifier, onQueued };
}

describe('in-store pickup HTTP readiness', () => {
  it.each([
    ['runtime absent', { runtime: false }], ['contact migration absent', { ready: false }],
    ['reservations off', { commerce: { reservationsEnabled: false } }],
  ] as const)('keeps requests closed when %s', async (_name, input) => {
    const { app, commerceDb } = await setup(input);
    const capabilities = (await app.inject({ url: base + '/capabilities' })).json();
    expect(capabilities.reservationsEnabled).toBe(false);
    expect(capabilities.paymentMode).toBe('in_store');
    expect(capabilities.unavailableReason).toBeTruthy();
    const response = await app.inject({ method: 'POST', url: memberPath, headers, payload: requestBody });
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('COMMERCE_NOT_READY');
    expect(commerceDb.requestReservation).not.toHaveBeenCalled();
  });
  it('accepts pickup without any payment gateway or push configuration', async () => {
    const { app, commerceDb } = await setup({ commerce: { pushEnabled: false } });
    const capabilities = (await app.inject({ url: base + '/capabilities' })).json();
    expect(capabilities).toEqual({ schemaReady: true, reservationsEnabled: true, paymentMode: 'in_store', pushEnabled: false, pushTestEnabled: false, noticePushEnabled: false, menuLayoutReady: false, chatEnabled: true, pickupLifecycleReady: false, pickupLifecycleVersion: 1, pickupPolicyVersion: PICKUP_POLICY_VERSION, unavailableReason: null });
    expect(capabilities).not.toHaveProperty('paymentsReady');
    expect(capabilities).not.toHaveProperty('paymentMethods');
    const response = await app.inject({ method: 'POST', url: memberPath, headers, payload: requestBody });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(reservation);
    expect(commerceDb.requestReservation).toHaveBeenCalledOnce();
  });
  it('keeps existing membership and health available before contact migration', async () => {
    const { app, commerceDb, db } = await setup({ ready: false });
    expect((await app.inject({ url: base + '/capabilities' })).json()).toMatchObject({ schemaReady: false, paymentMode: 'in_store', pushEnabled: false });
    expect((await app.inject({ url: base + '/offers' })).statusCode).toBe(503);
    expect((await app.inject({ url: memberPath, headers })).statusCode).toBe(503);
    const health = await app.inject({ url: '/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json().features).toMatchObject({ commerceApiVersion: 3, commerceSchemaReady: false });
    expect((await app.inject({ url: '/v1/stores/tamaya/me', headers })).statusCode).toBe(200);
    expect(db.getMe).toHaveBeenCalledWith('tamaya', actor);
    expect(commerceDb.listOffers).not.toHaveBeenCalled();
    expect(commerceDb.listReservations).not.toHaveBeenCalled();
  });
});

describe('own-device push test HTTP contract', () => {
  const path = base + '/me/push-tests';
  const payload = { installationId, category: 'booking' };
  it('queues only the authenticated installation request and wakes the existing worker', async () => {
    const { app, commerceDb, onQueued } = await setup();
    const response = await app.inject({ method: 'POST', url: path, headers, payload });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ id: messageId, state: 'pending', category: 'booking' });
    expect(commerceDb.queuePushTest).toHaveBeenCalledExactlyOnceWith('tamaya', installationId, 'booking', {
      actor, idempotencyKey: headers['idempotency-key'], fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(onQueued).toHaveBeenCalledOnce();
    expect(commerceDb.announceTimeSale).not.toHaveBeenCalled();
    expect(response.headers['cache-control']).toBe('no-store');
    expect((await app.inject({ url: '/health' })).json().features.pushTestVersion).toBe(1);
  });
  it.each([
    { ...payload, token: 'ExpoPushToken[other-device-token]' }, { ...payload, uid: 'another-user' },
    { ...payload, storeId: 'another-store' }, { ...payload, title: 'custom title' },
    { ...payload, body: 'custom content' }, { ...payload, recipients: ['anyone'] },
    { ...payload, delaySeconds: 0 },
    { ...payload, category: 'all' }, { ...payload, installationId: 'not-a-uuid' },
    { category: 'booking' }, { installationId },
  ])('rejects arbitrary recipients/content and incomplete input: %j', async input => {
    const { app, commerceDb, onQueued } = await setup();
    const response = await app.inject({ method: 'POST', url: path, headers, payload: input });
    expect(response.statusCode).toBe(400);
    expect(commerceDb.queuePushTest).not.toHaveBeenCalled();
    expect(onQueued).not.toHaveBeenCalled();
  });
  it('requires a verified expected-project actor and an operation key', async () => {
    const { app, commerceDb, verifier } = await setup();
    expect((await app.inject({ method: 'POST', url: path, payload })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: path, payload, headers: { authorization: headers.authorization } })).statusCode).toBe(400);
    vi.mocked(verifier.verify).mockResolvedValue({ ...actor, projectId: 'other-project' });
    expect((await app.inject({ method: 'POST', url: path, headers, payload })).statusCode).toBe(401);
    vi.mocked(verifier.verify).mockResolvedValue({ ...actor, emailVerified: false });
    expect((await app.inject({ method: 'POST', url: path, headers, payload })).statusCode).toBe(403);
    expect(commerceDb.queuePushTest).not.toHaveBeenCalled();
  });
  it('blocks another store before database or identity access', async () => {
    const { app, commerceDb, verifier } = await setup();
    for (const [method, url, body] of [
      ['POST', path, payload], ['GET', path + '/' + messageId, undefined],
    ] as const) expect((await app.inject({ method, url: url.replace('/stores/tamaya/', '/stores/other/'), headers, payload: body })).statusCode).toBe(404);
    expect(commerceDb.schemaReady).not.toHaveBeenCalled();
    expect(verifier.verify).not.toHaveBeenCalled();
  });
  it('fails closed without configured delivery while retaining authenticated status reads', async () => {
    const { app, commerceDb, onQueued } = await setup({ commerce: { pushEnabled: false } });
    expect((await app.inject({ url: base + '/capabilities' })).json().pushTestEnabled).toBe(false);
    const blocked = await app.inject({ method: 'POST', url: path, headers, payload });
    expect(blocked.statusCode).toBe(503);
    expect(blocked.json().error.code).toBe('PUSH_NOT_CONFIGURED');
    expect(commerceDb.queuePushTest).not.toHaveBeenCalled();
    expect(onQueued).not.toHaveBeenCalled();
    const response = await app.inject({ url: path + '/' + messageId, headers });
    expect(response.statusCode).toBe(200);
    expect(response.json().state).toBe('accepted');
    expect(commerceDb.getPushTest).toHaveBeenCalledExactlyOnceWith('tamaya', messageId, actor);
    expect(response.headers['cache-control']).toBe('no-store');
    expect((await app.inject({ url: path + '/' + messageId })).statusCode).toBe(401);
  });
  it('keeps provider and database failure details private without waking delivery', async () => {
    const { app, commerceDb, onQueued } = await setup();
    commerceDb.queuePushTest.mockRejectedValue(new Error('secret-token provider raw content'));
    const response = await app.inject({ method: 'POST', url: path, headers, payload });
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain('secret-token');
    expect(onQueued).not.toHaveBeenCalled();
  });
});

describe('pickup HTTP authorization and validated contact input', () => {
  it('rejects another store before identity verification or commerce access', async () => {
    const { app, verifier, commerceDb } = await setup({ staff: true });
    for (const [method, url, payload] of [
      ['GET', base + '/capabilities', undefined], ['GET', base + '/offers', undefined],
      ['GET', memberPath, undefined], ['POST', memberPath, requestBody],
      ['POST', base + '/staff/time-sales', { title: 'ご案内', body: '本日のお知らせ' }],
    ] as const) {
      const response = await app.inject({ method, url: url.replace('/stores/tamaya/', '/stores/another-store/'), headers, payload });
      expect(response.statusCode).toBe(404);
      expect(response.json().error.code).toBe('STORE_NOT_FOUND');
    }
    expect(verifier.verify).not.toHaveBeenCalled();
    expect(commerceDb.schemaReady).not.toHaveBeenCalled();
  });
  it.each([
    ['GET', '/staff/offers', undefined], ['POST', '/staff/offers', offerBody],
    ['PUT', '/staff/offers/' + offerId, { ...offerBody, expectedVersion: 1 }], ['GET', '/staff/reservations', undefined],
    ['POST', '/staff/reservations/' + reservationId + '/decision', { decision: 'approve', expectedVersion: 1 }],
    ['POST', '/staff/reservations/' + reservationId + '/collect', { expectedVersion: 1 }],
    ['POST', '/staff/time-sales', { title: 'ご案内', body: '本日のお知らせ' }],
  ] as const)('requires live staff authority for %s %s', async (method, suffix, payload) => {
    const { app, commerceDb, db, onQueued } = await setup();
    const response = await app.inject({ method, url: base + suffix, headers, payload });
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('FORBIDDEN');
    expect(db.getStaff).toHaveBeenCalledWith('tamaya', actor);
    for (const method of ['listOffers', 'saveOffer', 'listReservations', 'decideReservation', 'collectReservation', 'announceTimeSale'] as const) expect(commerceDb[method]).not.toHaveBeenCalled();
    expect(onQueued).not.toHaveBeenCalled();
  });
  it('requires verified identity from the expected Firebase project for contact data', async () => {
    const { app, verifier, commerceDb } = await setup();
    expect((await app.inject({ url: memberPath })).statusCode).toBe(401);
    vi.mocked(verifier.verify).mockResolvedValue({ ...actor, projectId: 'another-project' });
    expect((await app.inject({ url: memberPath, headers })).statusCode).toBe(401);
    vi.mocked(verifier.verify).mockResolvedValue({ ...actor, emailVerified: false });
    const response = await app.inject({ url: memberPath, headers });
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('EMAIL_NOT_VERIFIED');
    expect(commerceDb.listReservations).not.toHaveBeenCalled();
    expect(response.body).not.toContain(requestBody.customerName);
    expect(response.body).not.toContain(requestBody.customerPhone);
  });
  const { customerName: _omittedName, ...withoutName } = requestBody;
  const { customerPhone: _omittedPhone, ...withoutPhone } = requestBody;
  it.each([
    ['POST', '/me/reservations', withoutName], ['POST', '/me/reservations', withoutPhone],
    ['POST', '/me/reservations', { ...requestBody, customerName: '' }], ['POST', '/me/reservations', { ...requestBody, customerPhone: '' }],
    ['POST', '/me/reservations', { ...requestBody, customerName: null }], ['POST', '/me/reservations', { ...requestBody, customerPhone: 9012345678 }],
    ['POST', '/me/reservations', { ...requestBody, customerName: '名'.repeat(81) }], ['POST', '/me/reservations', { ...requestBody, customerPhone: '0'.repeat(65) }],
    ['POST', '/me/reservations', { ...requestBody, totalAmountYen: 1 }], ['POST', '/me/reservations', { ...requestBody, memberId: 'another-customer' }],
    ['POST', '/me/reservations', { ...requestBody, paid: true }], ['POST', '/me/reservations', { ...requestBody, paymentMode: 'online' }],
    ['POST', '/me/reservations', { ...requestBody, quantity: '2' }], ['POST', '/me/reservations', { ...requestBody, quantity: 0 }],
    ['POST', '/me/reservations', { ...requestBody, quantity: 100 }], ['POST', '/me/reservations', { ...requestBody, offerId: 'not-a-uuid' }],
    ['POST', '/staff/offers', { ...offerBody, priceYen: 1.5 }], ['POST', '/staff/offers', { ...offerBody, priceYen: -1 }],
    ['POST', '/staff/offers', { ...offerBody, storeId: 'another-store' }],
    ['POST', '/staff/reservations/' + reservationId + '/decision', { decision: 'paid', expectedVersion: 1 }],
    ['POST', '/staff/reservations/' + reservationId + '/decision', { decision: 'approve', expectedVersion: 1, totalAmountYen: 1 }],
    ['PUT', '/me/push-devices', { installationId, token: 'ExponentPushToken[fixture]', platform: 'ios', bookingUpdates: true, marketing: false, uid: 'another-user' }],
    ['POST', '/staff/time-sales', { title: 'ご案内', body: '本日のお知らせ', tokens: ['arbitrary-device'] }],
  ] as const)('rejects missing contact or body tampering in %s %s: %j', async (method, suffix, payload) => {
    const { app, commerceDb } = await setup({ staff: true });
    const response = await app.inject({ method, url: base + suffix, headers, payload });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('INVALID_REQUEST');
    for (const method of ['requestReservation', 'saveOffer', 'decideReservation', 'registerPushDevice', 'announceTimeSale'] as const) expect(commerceDb[method]).not.toHaveBeenCalled();
  });
  it('requires an operation key and fingerprints authenticated contact input', async () => {
    const { app, commerceDb, onQueued } = await setup();
    const response = await app.inject({ method: 'POST', url: memberPath, headers: { authorization: headers.authorization }, payload: requestBody });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect(commerceDb.requestReservation).not.toHaveBeenCalled();
    expect(onQueued).not.toHaveBeenCalled();
    expect((await app.inject({ method: 'POST', url: memberPath, headers, payload: requestBody })).statusCode).toBe(200);
    const first = commerceDb.requestReservation.mock.calls[0];
    expect(first).toEqual(['tamaya', requestBody, { actor, idempotencyKey: headers['idempotency-key'], fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) }]);
    await app.inject({ method: 'POST', url: memberPath, headers, payload: Object.fromEntries(Object.entries(requestBody).reverse()) });
    expect(commerceDb.requestReservation.mock.calls[1][2].fingerprint).toBe(first[2].fingerprint);
    await app.inject({ method: 'POST', url: memberPath, headers, payload: { ...requestBody, customerPhone: '09098765432' } });
    expect(commerceDb.requestReservation.mock.calls[2][2].fingerprint).not.toBe(first[2].fingerprint);
  });
  it('never reads private reservations for public offers or readiness', async () => {
    const { app, commerceDb, verifier } = await setup();
    for (const url of [base + '/offers', base + '/capabilities']) {
      const response = await app.inject({ url });
      expect(response.statusCode).toBe(200);
      expect(response.body).not.toContain(requestBody.customerName);
      expect(response.body).not.toContain(requestBody.customerPhone);
    }
    expect(commerceDb.listReservations).not.toHaveBeenCalled();
    expect(verifier.verify).not.toHaveBeenCalled();
    const response = await app.inject({ url: memberPath, headers });
    expect(response.json()[0]).toMatchObject({ customerName: requestBody.customerName, customerPhone: requestBody.customerPhone });
    expect(response.headers['cache-control']).toBe('no-store');
    expect(commerceDb.listReservations).toHaveBeenCalledWith('tamaya', actor);
  });
});

describe('approval and collection HTTP boundaries', () => {
  it('returns approved immediately and wakes notification without any payment step', async () => {
    const { app, commerceDb, onQueued } = await setup({ staff: true });
    const response = await app.inject({ method: 'POST', url: base + '/staff/reservations/' + reservationId + '/decision', headers, payload: { decision: 'approve', expectedVersion: 1 } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ id: reservationId, status: 'approved', customerName: requestBody.customerName });
    expect(response.json()).not.toHaveProperty('paymentExpiresAt');
    expect(response.json()).not.toHaveProperty('paidAt');
    expect(commerceDb.decideReservation).toHaveBeenCalledWith('tamaya', reservationId, { decision: 'approve', expectedVersion: 1 }, expect.objectContaining({ actor }));
    expect(onQueued).toHaveBeenCalledOnce();
  });
  it('propagates collection refusal for an unapproved reservation', async () => {
    const { app, commerceDb, onQueued } = await setup({ staff: true });
    commerceDb.collectReservation.mockRejectedValue(new DomainError('RESERVATION_CHANGED', 409, '承認済みの取り置きを確認してください。'));
    const response = await app.inject({ method: 'POST', url: base + '/staff/reservations/' + reservationId + '/collect', headers, payload: { expectedVersion: 1 } });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe('RESERVATION_CHANGED');
    expect(commerceDb.collectReservation).toHaveBeenCalledOnce();
    expect(onQueued).not.toHaveBeenCalled();
  });
  it('collects using the authorized actor and version, then wakes the completion notification worker', async () => {
    const { app, commerceDb, onQueued } = await setup({ staff: true });
    const response = await app.inject({ method: 'POST', url: base + '/staff/reservations/' + reservationId + '/collect', headers, payload: { expectedVersion: 2 } });
    expect(response.statusCode).toBe(200);
    expect(response.json().status).toBe('collected');
    expect(commerceDb.collectReservation).toHaveBeenCalledWith('tamaya', reservationId, 2, expect.objectContaining({ actor }));
    expect(onQueued).toHaveBeenCalledOnce();
  });
});

describe('removed online payment routes', () => {
  it.each([
    ['POST', memberPath + '/' + reservationId + '/checkout', { method: 'card' }],
    ['POST', memberPath + '/' + reservationId + '/checkout', { method: 'paypay', paid: true, amountYen: 1 }],
    ['POST', base + '/payments/webhook', { type: 'payment.captured', paid: true }],
    ['GET', '/payments/return?paid=true&status=paid&reservationId=' + reservationId, undefined],
  ] as const)('does not expose %s %s', async (method, url, payload) => {
    const { app, commerceDb, onQueued } = await setup({ staff: true });
    const response = await app.inject({ method, url, headers, payload });
    expect(response.statusCode).toBe(404);
    expect(response.headers.location).toBeUndefined();
    for (const method of ['requestReservation', 'decideReservation', 'collectReservation'] as const) expect(commerceDb[method]).not.toHaveBeenCalled();
    expect(onQueued).not.toHaveBeenCalled();
  });
});

describe('normal JSON and HTTP security headers', () => {
  it('parses contact input as JSON and retains CORS and private response protection', async () => {
    const { app, commerceDb } = await setup();
    const origin = 'https://customer.example.invalid';
    const preflight = await app.inject({ method: 'OPTIONS', url: memberPath, headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'Authorization, Content-Type, Idempotency-Key' } });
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
    expect((await app.inject({ url: base + '/offers', headers: { origin: 'https://evil.example.invalid' } })).headers['access-control-allow-origin']).toBeUndefined();
  });
  it('rejects malformed or oversized JSON before a reservation is stored', async () => {
    const { app, commerceDb } = await setup();
    expect((await app.inject({ method: 'POST', url: memberPath, headers: { ...headers, 'content-type': 'application/json' }, payload: '{broken' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: memberPath, headers: { ...headers, 'content-type': 'application/json' }, payload: JSON.stringify({ ...requestBody, note: 'x'.repeat(33 * 1024) }) })).statusCode).toBe(413);
    expect(commerceDb.requestReservation).not.toHaveBeenCalled();
  });
});

describe('commerce HTTP push readiness', () => {
  it('rejects unconfigured time sales but still permits authenticated consent withdrawal', async () => {
    const { app, commerceDb, onQueued } = await setup({ staff: true, commerce: { pushEnabled: false } });
    expect((await app.inject({ url: base + '/capabilities' })).json().pushEnabled).toBe(false);
    const response = await app.inject({ method: 'POST', url: base + '/staff/time-sales', headers, payload: { title: '本日のお知らせ', body: '店頭へお越しください。' } });
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('PUSH_NOT_CONFIGURED');
    expect(commerceDb.announceTimeSale).not.toHaveBeenCalled();
    expect(onQueued).not.toHaveBeenCalled();
    expect((await app.inject({ method: 'DELETE', url: base + '/me/push-devices/' + installationId, headers })).statusCode).toBe(200);
    expect(commerceDb.unregisterPushDevice).toHaveBeenCalledWith('tamaya', installationId, expect.objectContaining({ actor }));
  });
  it('reports durable queuing rather than delivery when worker wake-up fails', async () => {
    const onQueued = vi.fn(async () => { throw new Error('fixture worker unavailable'); });
    const { app } = await setup({ staff: true, commerce: { onQueued } });
    const response = await app.inject({ method: 'POST', url: base + '/staff/time-sales', headers, payload: { title: '本日のお知らせ', body: '店頭へお越しください。' } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ id: 'sale-fixture', queued: true, recipients: 2 });
    expect(response.json()).not.toHaveProperty('delivered');
    expect(response.json()).not.toHaveProperty('sent');
    expect(onQueued).toHaveBeenCalledTimes(1);
  });
});

describe('per-reservation conversation HTTP contract', () => {
  it('keeps pickup available while message migration is missing', async () => {
    const { app, commerceDb, onQueued } = await setup({ chatReady: false });
    const capabilities = (await app.inject({ url: base + '/capabilities' })).json();
    expect(capabilities).toMatchObject({ schemaReady: true, reservationsEnabled: true, chatEnabled: false });
    expect((await app.inject({ method: 'POST', url: memberPath, headers, payload: requestBody })).statusCode).toBe(200);
    onQueued.mockClear();
    for (const [method, payload] of [['GET', undefined], ['POST', { text: '連絡です。' }]] as const) {
      const response = await app.inject({ method, url: chatPath, headers, payload });
      expect(response.statusCode).toBe(503);
      expect(response.json().error.code).toBe('CHAT_NOT_READY');
    }
    expect(commerceDb.listReservationMessages).not.toHaveBeenCalled();
    expect(commerceDb.sendReservationMessage).not.toHaveBeenCalled();
    expect(onQueued).not.toHaveBeenCalled();
  });

  it.each([['customer', chatPath, false], ['staff', staffChatPath, true]] as const)(
    'loads the %s conversation with route-derived identity, role and an optional earlier-page cursor', async (_role, path, staffView) => {
      const { app, commerceDb, onQueued } = await setup({ staff: true });
      const first = await app.inject({ url: path, headers });
      expect(first.statusCode).toBe(200);
      expect(first.json()).toEqual({ messages: [chatMessage], nextCursor: null, canSend: true });
      expect(commerceDb.listReservationMessages.mock.calls[0].slice(0, 4)).toEqual(['tamaya', reservationId, actor, staffView]);
      expect(commerceDb.listReservationMessages.mock.calls[0][4]).toBeUndefined();
      const older = await app.inject({ url: path + '?before=' + olderMessageId, headers });
      expect(older.statusCode).toBe(200);
      expect(commerceDb.listReservationMessages).toHaveBeenLastCalledWith('tamaya', reservationId, actor, staffView, olderMessageId);
      expect(first.headers['cache-control']).toBe('no-store');
      expect(first.headers['x-content-type-options']).toBe('nosniff');
      expect(onQueued).not.toHaveBeenCalled();
    },
  );

  it.each([['customer', chatPath, false], ['staff', staffChatPath, true]] as const)(
    'sends a trimmed %s message without accepting sender-role or member claims', async (_role, path, staffView) => {
      const { app, commerceDb, onQueued } = await setup({ staff: true });
      const response = await app.inject({ method: 'POST', url: path, headers, payload: { text: '  受取時間の相談です。\n15時でもよいですか？  ' } });
      expect(response.statusCode).toBe(200);
      expect(commerceDb.sendReservationMessage).toHaveBeenCalledWith('tamaya', reservationId, '受取時間の相談です。\n15時でもよいですか？', expect.objectContaining({
        actor, idempotencyKey: headers['idempotency-key'], fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      }), staffView);
      expect(response.json()).toMatchObject({ reservationId, senderRole: staffView ? 'staff' : 'customer', text: '受取時間の相談です。\n15時でもよいですか？' });
      expect(response.json()).not.toHaveProperty('senderUid');
      expect(response.json()).not.toHaveProperty('customerPhone');
      expect(response.json()).not.toHaveProperty('delivered');
      expect(response.headers['cache-control']).toBe('no-store');
      expect(onQueued).toHaveBeenCalledExactlyOnceWith();
    },
  );

  it.each([['GET', undefined], ['POST', { text: '相談です。' }]] as const)('requires verified member identity for %s messages', async (method, payload) => {
    const { app, verifier, commerceDb } = await setup();
    expect((await app.inject({ method, url: chatPath, payload })).statusCode).toBe(401);
    vi.mocked(verifier.verify).mockResolvedValue({ ...actor, projectId: 'another-project' });
    expect((await app.inject({ method, url: chatPath, headers, payload })).statusCode).toBe(401);
    vi.mocked(verifier.verify).mockResolvedValue({ ...actor, emailVerified: false });
    expect((await app.inject({ method, url: chatPath, headers, payload })).statusCode).toBe(403);
    expect(commerceDb.listReservationMessages).not.toHaveBeenCalled();
    expect(commerceDb.sendReservationMessage).not.toHaveBeenCalled();
  });

  it.each([['GET', undefined], ['POST', { text: '相談です。' }]] as const)('requires live staff authority for %s staff messages', async (method, payload) => {
    const { app, commerceDb } = await setup();
    const response = await app.inject({ method, url: staffChatPath, headers, payload });
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('FORBIDDEN');
    expect(commerceDb.listReservationMessages).not.toHaveBeenCalled();
    expect(commerceDb.sendReservationMessage).not.toHaveBeenCalled();
  });

  it.each([
    {}, { text: '' }, { text: '  \n\t ' }, { text: '\0' }, { text: null }, { text: 123 }, { text: '文'.repeat(1001) },
    { text: '相談', senderRole: 'staff' }, { text: '相談', uid: 'another-member' },
    { text: '相談', reservationId: offerId }, { text: '相談', sequence: 99 },
  ])('rejects invalid or spoofed message content %j', async payload => {
    const { app, commerceDb, onQueued } = await setup({ staff: true });
    for (const url of [chatPath, staffChatPath]) {
      const response = await app.inject({ method: 'POST', url, headers, payload });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe('INVALID_REQUEST');
    }
    expect(commerceDb.sendReservationMessage).not.toHaveBeenCalled();
    expect(onQueued).not.toHaveBeenCalled();
  });

  it.each(['?before=not-a-uuid', '?before=', '?before=' + olderMessageId + '&limit=500', '?senderRole=staff', '?before=' + olderMessageId + '&before=' + messageId])(
    'rejects an invalid pagination cursor or unrecognized query %s', async query => {
      const { app, commerceDb } = await setup({ staff: true });
      for (const url of [chatPath, staffChatPath]) {
        const response = await app.inject({ url: url + query, headers });
        expect(response.statusCode).toBe(400);
        expect(response.json().error.code).toBe('INVALID_REQUEST');
      }
      expect(commerceDb.listReservationMessages).not.toHaveBeenCalled();
    },
  );

  it('rejects another deployment store before reading or sending chat', async () => {
    const { app, commerceDb, verifier } = await setup({ staff: true });
    for (const path of [chatPath, staffChatPath]) {
      for (const [method, payload] of [['GET', undefined], ['POST', { text: '相談です。' }]] as const) {
        const response = await app.inject({ method, url: path.replace('/stores/tamaya/', '/stores/another-store/'), headers, payload });
        expect(response.statusCode).toBe(404);
        expect(response.json().error.code).toBe('STORE_NOT_FOUND');
      }
    }
    expect(commerceDb.chatSchemaReady).not.toHaveBeenCalled();
    expect(commerceDb.listReservationMessages).not.toHaveBeenCalled();
    expect(commerceDb.sendReservationMessage).not.toHaveBeenCalled();
    expect(verifier.verify).not.toHaveBeenCalled();
  });

  it('requires an operation key before saving a message', async () => {
    const { app, commerceDb, onQueued } = await setup();
    const response = await app.inject({ method: 'POST', url: chatPath, headers: { authorization: headers.authorization }, payload: { text: '相談です。' } });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect(commerceDb.sendReservationMessage).not.toHaveBeenCalled();
    expect(onQueued).not.toHaveBeenCalled();
  });

  it('does not bypass a repository ownership refusal or disclose the conversation', async () => {
    const { app, commerceDb, onQueued } = await setup();
    commerceDb.listReservationMessages.mockRejectedValue(new DomainError('RESERVATION_NOT_FOUND', 404, '取り置きが見つかりません。'));
    commerceDb.sendReservationMessage.mockRejectedValue(new DomainError('RESERVATION_NOT_FOUND', 404, '取り置きが見つかりません。'));
    for (const [method, payload] of [['GET', undefined], ['POST', { text: '相談です。' }]] as const) {
      const response = await app.inject({ method, url: chatPath, headers, payload });
      expect(response.statusCode).toBe(404);
      expect(response.body).not.toContain(chatMessage.text);
      expect(response.body).not.toContain(requestBody.customerPhone);
    }
    expect(onQueued).not.toHaveBeenCalled();
  });

  it('preserves the repository read-only state and refuses a write to a closed conversation', async () => {
    const { app, commerceDb, onQueued } = await setup();
    commerceDb.listReservationMessages.mockResolvedValue({ messages: [chatMessage], nextCursor: null, canSend: false });
    commerceDb.sendReservationMessage.mockRejectedValue(new DomainError('CHAT_CLOSED', 409, 'この取り置きへの送信は終了しています。'));
    const read = await app.inject({ url: chatPath, headers });
    expect(read.statusCode).toBe(200);
    expect(read.json().canSend).toBe(false);
    const write = await app.inject({ method: 'POST', url: chatPath, headers, payload: { text: '相談です。' } });
    expect(write.statusCode).toBe(409);
    expect(write.json().error.code).toBe('CHAT_CLOSED');
    expect(onQueued).not.toHaveBeenCalled();
  });

  it('keeps accepted chat durable when waking the push worker fails', async () => {
    const onQueued = vi.fn(async () => { throw new Error('fixture worker unavailable'); });
    const { app, commerceDb } = await setup({ commerce: { onQueued } });
    const response = await app.inject({ method: 'POST', url: chatPath, headers, payload: { text: '相談です。' } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ id: messageId, text: '相談です。' });
    expect(response.json()).not.toHaveProperty('delivered');
    expect(commerceDb.sendReservationMessage).toHaveBeenCalledOnce();
  });

  it('does not disclose or read chat from public commerce routes', async () => {
    const { app, commerceDb, verifier } = await setup();
    for (const url of [base + '/offers', base + '/capabilities']) {
      const response = await app.inject({ url });
      expect(response.statusCode).toBe(200);
      expect(response.body).not.toContain(chatMessage.text);
      expect(response.body).not.toContain(messageId);
    }
    expect(commerceDb.listReservationMessages).not.toHaveBeenCalled();
    expect(commerceDb.sendReservationMessage).not.toHaveBeenCalled();
    expect(verifier.verify).not.toHaveBeenCalled();
  });
});

describe('pickup lifecycle and complete staff management HTTP contract', () => {
  const pagePath = base + '/staff/reservations/page';
  const dashboardPath = base + '/staff/dashboard';
  const detailPath = base + '/staff/reservations/' + reservationId;
  const pausePath = detailPath + '/auto-cancel';
  it('advertises optional lifecycle capability without closing legacy pickup before SQL008', async () => {
    const { app, commerceDb } = await setup();
    expect((await app.inject({ url: base + '/capabilities' })).json()).toMatchObject({ pickupLifecycleReady: false, pickupLifecycleVersion: 1, pickupPolicyVersion: PICKUP_POLICY_VERSION });
    expect((await app.inject({ method: 'POST', url: memberPath, headers, payload: requestBody })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: memberPath, headers, payload: { ...requestBody, acceptedPickupPolicyVersion: PICKUP_POLICY_VERSION } })).statusCode).toBe(503);
    expect(commerceDb.requestReservation).toHaveBeenCalledOnce();
  });
  it('sends the explicit accepted policy only for a ready server and rejects a stale policy', async () => {
    const { app, commerceDb } = await setup({ lifecycleReady: true });
    const payload = { ...requestBody, acceptedPickupPolicyVersion: PICKUP_POLICY_VERSION };
    expect((await app.inject({ method: 'POST', url: memberPath, headers, payload })).statusCode).toBe(200);
    expect(commerceDb.requestReservation).toHaveBeenCalledWith('tamaya', payload, expect.objectContaining({ actor }));
    expect((await app.inject({ method: 'POST', url: memberPath, headers, payload: { ...payload, acceptedPickupPolicyVersion: 'old' } })).statusCode).toBe(409);
  });
  it('keeps dashboard, pages, notification target detail and pause operations private to staff', async () => {
    const { app, commerceDb } = await setup({ lifecycleReady: true });
    for (const url of [dashboardPath, pagePath + '?filter=today', detailPath]) {
      expect((await app.inject({ url })).statusCode).toBe(401);
      expect((await app.inject({ url, headers })).statusCode).toBe(403);
    }
    expect((await app.inject({ method: 'POST', url: pausePath, headers, payload: { expectedVersion: 1, paused: true } })).statusCode).toBe(403);
    expect(commerceDb.getStaffDashboard).not.toHaveBeenCalled(); expect(commerceDb.setReservationAutoCancelPaused).not.toHaveBeenCalled();
  });
  it('accepts a paginated staff filter, forwards only bounded cursor fields, and resolves one owned target', async () => {
    const { app, commerceDb } = await setup({ staff: true, lifecycleReady: true });
    expect((await app.inject({ url: dashboardPath, headers })).json()).toMatchObject({ counts: { requested: 1, today: 1 } });
    expect((await app.inject({ url: pagePath + '?filter=today&cursor=fixture-cursor', headers })).statusCode).toBe(200);
    expect(commerceDb.listStaffReservationsPage).toHaveBeenCalledWith('tamaya', actor, { filter: 'today', cursor: 'fixture-cursor' });
    expect((await app.inject({ url: detailPath, headers })).statusCode).toBe(200);
    expect(commerceDb.getStaffReservation).toHaveBeenCalledWith('tamaya', reservationId, actor);
    for (const query of ['?filter=foreign', '?filter=all&uid=other', '?filter=all&cursor=' + 'x'.repeat(513), '?cursor=missing-filter']) {
      expect((await app.inject({ url: pagePath + query, headers })).statusCode).toBe(400);
    }
  });
  it('requires the literal pause boolean, expected version, authenticated operation and matching store', async () => {
    const { app, commerceDb, onQueued } = await setup({ staff: true, lifecycleReady: true });
    expect((await app.inject({ method: 'POST', url: pausePath, headers, payload: { expectedVersion: 1, paused: true } })).statusCode).toBe(200);
    expect(commerceDb.setReservationAutoCancelPaused).toHaveBeenCalledWith('tamaya', reservationId, { expectedVersion: 1, paused: true }, expect.objectContaining({ actor }));
    expect(onQueued).toHaveBeenCalledOnce();
    for (const payload of [{ expectedVersion: 1, paused: 'true' }, { expectedVersion: 1 }, { paused: true }, { expectedVersion: 1, paused: true, uid: 'other' }, { expectedVersion: 1, paused: true, autoCancelAt: instant }, { expectedVersion: 1, paused: false, confirmImmediateCancel: 'true' }]) {
      expect((await app.inject({ method: 'POST', url: pausePath, headers, payload })).statusCode).toBe(400);
    }
    expect((await app.inject({ method: 'POST', url: pausePath, headers: { authorization: headers.authorization }, payload: { expectedVersion: 1, paused: false } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: pausePath.replace('/tamaya/', '/other/'), headers, payload: { expectedVersion: 1, paused: true } })).statusCode).toBe(404);
    expect(commerceDb.setReservationAutoCancelPaused).toHaveBeenCalledOnce();
  });
  it('forwards immediate cancellation consent only as a literal optional boolean', async () => {
    const { app, commerceDb } = await setup({ staff: true, lifecycleReady: true });
    const payload = { expectedVersion: 2, paused: false, confirmImmediateCancel: true };
    expect((await app.inject({ method: 'POST', url: pausePath, headers, payload })).statusCode).toBe(200);
    expect(commerceDb.setReservationAutoCancelPaused).toHaveBeenCalledWith('tamaya', reservationId, payload, expect.objectContaining({ actor }));
  });
  it('keeps old membership, chat and pickup available while new lifecycle APIs return preparation status', async () => {
    const { app, commerceDb } = await setup({ staff: true });
    for (const url of [dashboardPath, pagePath + '?filter=all']) expect((await app.inject({ url, headers })).statusCode).toBe(503);
    expect((await app.inject({ method: 'POST', url: pausePath, headers, payload: { expectedVersion: 1, paused: true } })).statusCode).toBe(503);
    expect((await app.inject({ url: memberPath, headers })).statusCode).toBe(200);
    expect((await app.inject({ url: staffChatPath, headers })).statusCode).toBe(200);
    expect(commerceDb.setReservationAutoCancelPaused).not.toHaveBeenCalled();
  });
  it('does not turn a repository missing/foreign target into a detail or pause success', async () => {
    const { app, commerceDb } = await setup({ staff: true, lifecycleReady: true });
    commerceDb.getStaffReservation.mockRejectedValue(new DomainError('RESERVATION_NOT_FOUND', 404, '取り置きが見つかりません。'));
    commerceDb.setReservationAutoCancelPaused.mockRejectedValue(new DomainError('RESERVATION_NOT_FOUND', 404, '取り置きが見つかりません。'));
    expect((await app.inject({ url: detailPath, headers })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: pausePath, headers, payload: { expectedVersion: 1, paused: true } })).statusCode).toBe(404);
  });
});

describe('standard browser push HTTP registration', () => {
  const publicKey = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString('base64url');
  const payload = { installationId, platform: 'web', bindingId: '66666666-6666-4666-8666-666666666666', bookingUpdates: true, marketing: false, notices: false,
    subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/synthetic-subscription', expirationTime: null,
      keys: { p256dh: publicKey, auth: Buffer.alloc(16, 2).toString('base64url') } } };
  it.each([[false, true], [true, false]] as const)('keeps browser readiness closed for enabled=%s and schema=%s, without affecting native registration', async (enabled, ready) => {
    const { app, commerceDb } = await setup({ webPushReady: ready, commerce: { webPush: { enabled, publicKey } } });
    const capability = (await app.inject(base + '/capabilities')).json();
    expect(capability.webPushReady).toBe(false); expect(capability.webPushVersion).toBe(1);
    expect(capability).not.toHaveProperty('webPushPublicKey'); expect(capability.pushEnabled).toBe(true);
    const denied = await app.inject({ method: 'PUT', url: base + '/me/push-devices', headers, payload });
    expect(denied.statusCode).toBe(503); expect(commerceDb.registerPushDevice).not.toHaveBeenCalled();
    const native = { installationId, platform: 'ios', token: 'ExpoPushToken[synthetic-native-device]', bookingUpdates: true, marketing: false };
    expect((await app.inject({ method: 'PUT', url: base + '/me/push-devices', headers, payload: native })).statusCode).toBe(200);
    expect(commerceDb.registerPushDevice).toHaveBeenCalledExactlyOnceWith('tamaya', native, expect.objectContaining({ actor }));
  });
  it('exposes only the public key and accepts one authenticated installation/subscription binding', async () => {
    const { app, commerceDb } = await setup({ webPushReady: true, commerce: { pushEnabled: false, webPush: { enabled: true, publicKey } } });
    const capability = (await app.inject(base + '/capabilities')).json();
    expect(capability).toMatchObject({ webPushReady: true, webPushPublicKey: publicKey, pushEnabled: false, pushTestEnabled: true });
    expect(Object.keys(capability).some(key => /private|secret|subject/i.test(key))).toBe(false);
    const response = await app.inject({ method: 'PUT', url: base + '/me/push-devices', headers, payload });
    expect(response.statusCode).toBe(200); expect(response.json()).toEqual({ registered: true });
    expect(commerceDb.registerPushDevice).toHaveBeenCalledExactlyOnceWith('tamaya', payload, expect.objectContaining({ actor }));
  });
  it('rejects arbitrary destinations, ambiguous native/browser fields, oversized data and missing authentication', async () => {
    const { app, commerceDb } = await setup({ webPushReady: true, commerce: { webPush: { enabled: true, publicKey } } });
    for (const invalid of [{ ...payload, subscription: { ...payload.subscription, endpoint: 'https://127.0.0.1/internal' } },
      { ...payload, token: 'ExpoPushToken[ambiguous-device]' }, { ...payload, bindingId: 'invalid' },
      { ...payload, subscription: { ...payload.subscription, endpoint: 'https://fcm.googleapis.com/' + 'x'.repeat(5000) } },
      { ...payload, subscription: { ...payload.subscription, keys: { ...payload.subscription.keys, extra: 'no' } } }]) {
      expect((await app.inject({ method: 'PUT', url: base + '/me/push-devices', headers, payload: invalid })).statusCode).toBe(400);
    }
    expect((await app.inject({ method: 'PUT', url: base + '/me/push-devices', headers: { 'idempotency-key': headers['idempotency-key'] }, payload })).statusCode).toBe(401);
    expect(commerceDb.registerPushDevice).not.toHaveBeenCalled();
  });
});
