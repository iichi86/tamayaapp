import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  assertPaymentCheckout, assertVerifiedPaymentEvent, createKomojuPaymentGateway,
  disabledPaymentGateway, type CreatePaymentCheckout, type KomojuGatewayOptions,
} from '../src/production/paymentGateway.js';

const reservationId = '11111111-1111-4111-8111-111111111111';
const instant = '2026-12-07T03:00:00.000Z';
const secretKey = 'online-key-fixture-not-a-real-key';
const webhookSecret = 'webhook-secret-fixture-not-a-real-secret';
const input = (): CreatePaymentCheckout => ({
  reservationId, storeId: 'demo-store', amountYen: 1200, method: 'card',
  returnUrl: 'https://shop.example.invalid/payments/return',
  expiresAt: '2026-12-07T03:15:00.000Z', idempotencyKey: 'attempt-fixture-123',
});
const session = () => ({
  id: 'session-fixture-123', resource: 'session', mode: 'payment',
  amount: 1200, currency: 'JPY', status: 'pending', expired: false,
  session_url: 'https://komoju.com/s/session-fixture-123',
  return_url: input().returnUrl,
  metadata: {
    integration: 'tamaya_pickup_v1', reservation_id: reservationId,
    store_id: 'demo-store', attempt_id: 'attempt-fixture-123', method: 'card',
  },
});
const payment = () => ({
  id: 'payment-fixture-123', resource: 'payment', status: 'captured',
  amount: 1200, tax: 0, total: 1200, currency: 'JPY', amount_refunded: 0,
  captured_at: instant, session: 'session-fixture-123', external_order_num: reservationId,
  payment_details: { type: 'credit_card' },
});
const paidSession = () => ({ ...session(), status: 'completed', payment: payment() });
const notification = (type = 'payment.captured') => ({
  id: 'event-fixture-123', resource: 'event', type, created_at: instant, data: payment(),
});
const raw = (value: unknown) => Buffer.from(JSON.stringify(value));
const headers = (body: Uint8Array) => ({ 'x-komoju-signature': createHmac('sha256', webhookSecret).update(body).digest('hex') });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const options = (fetchImpl: typeof fetch, extra: Partial<KomojuGatewayOptions> = {}): KomojuGatewayOptions => ({
  secretKey, webhookSecret, returnOrigin: 'https://shop.example.invalid',
  approvedMethods: ['card', 'paypay'], liveApproved: true,
  fetchImpl, now: () => new Date(instant), ...extra,
});

describe('payment gateway production gates', () => {
  it('defaults to disabled and never pretends a redirect is a payment', async () => {
    const gateway = disabledPaymentGateway();
    expect(gateway.ready).toBe(false);
    expect(gateway.methods).toEqual([]);
    await expect(gateway.createCheckout(input())).rejects.toMatchObject({ code: 'PAYMENTS_NOT_CONFIGURED', statusCode: 503 });
    await expect(gateway.verifyWebhook(raw({ paid: true }), {})).rejects.toMatchObject({ code: 'PAYMENTS_NOT_CONFIGURED' });
  });

  it.each([
    { liveApproved: false }, { secretKey: undefined }, { webhookSecret: undefined },
    { secretKey: 'sk_test_example123' },
    { webhookSecret: 'short' }, { approvedMethods: [] }, { returnOrigin: 'http://shop.example.invalid' },
    { returnOrigin: 'https://shop.example.invalid/path' }, { secretKey: 'key:password' },
  ])('stays closed for incomplete or unapproved merchant configuration %o', async (extra) => {
    const fetcher = vi.fn();
    const gateway = createKomojuPaymentGateway(options(fetcher, extra));
    expect(gateway.ready).toBe(false);
    await expect(gateway.createCheckout(input())).rejects.toMatchObject({ code: 'PAYMENTS_NOT_CONFIGURED' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('cannot accept test captured as real paid when liveApproved was mistakenly set', async () => {
    const fetcher = vi.fn(async () => json(paidSession()));
    const gateway = createKomojuPaymentGateway(options(fetcher, {
      liveApproved: true, secretKey: 'sk_test_example123',
    }));
    const body = raw(notification());
    expect(gateway.ready).toBe(false);
    expect(gateway.methods).toEqual([]);
    await expect(gateway.verifyWebhook(body, headers(body))).rejects.toMatchObject({
      code: 'PAYMENTS_NOT_CONFIGURED', statusCode: 503,
    });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe('KOMOJU hosted session creation', () => {
  it('sends the server JPY quote and only the selected payment method to the fixed API', async () => {
    const fetcher = vi.fn(async () => json(session()));
    const gateway = createKomojuPaymentGateway(options(fetcher));
    expect(await gateway.createCheckout(input())).toEqual({
      id: 'session-fixture-123', url: 'https://komoju.com/s/session-fixture-123', expiresAt: input().expiresAt,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://komoju.com/api/v1/sessions');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    const requestHeaders = init.headers as Record<string, string>;
    expect(requestHeaders.authorization).toBe('Basic ' + Buffer.from(secretKey + ':').toString('base64'));
    expect(requestHeaders).not.toHaveProperty('idempotency-key');
    expect(JSON.parse(init.body as string)).toEqual({
      mode: 'payment', amount: 1200, currency: 'JPY', return_url: input().returnUrl,
      expires_in_seconds: 900, default_locale: 'ja', payment_types: ['credit_card'],
      metadata: session().metadata, payment_data: { capture: 'auto', external_order_num: reservationId },
    });
  });

  it('maps PayPay only when explicitly approved for this merchant', async () => {
    const response = session(); response.metadata.method = 'paypay';
    const fetcher = vi.fn(async () => json(response));
    await createKomojuPaymentGateway(options(fetcher)).createCheckout({ ...input(), method: 'paypay' });
    expect(JSON.parse((fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].body as string).payment_types).toEqual(['paypay']);
    const denied = vi.fn();
    await expect(createKomojuPaymentGateway(options(denied, { approvedMethods: ['card'] }))
      .createCheckout({ ...input(), method: 'paypay' })).rejects.toMatchObject({ code: 'PAYMENT_METHOD_UNAVAILABLE' });
    expect(denied).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER])('rejects an invalid server quote %s before network use', async amountYen => {
    const fetcher = vi.fn();
    await expect(createKomojuPaymentGateway(options(fetcher)).createCheckout({ ...input(), amountYen }))
      .rejects.toMatchObject({ code: 'INVALID_PAYMENT_REQUEST' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    'http://shop.example.invalid/payments/return', 'https://evil.example.invalid/return',
    'https://user:password@shop.example.invalid/return', 'https://shop.example.invalid/return#fragment',
  ])('rejects an untrusted return URL %s', async returnUrl => {
    const fetcher = vi.fn();
    await expect(createKomojuPaymentGateway(options(fetcher)).createCheckout({ ...input(), returnUrl }))
      .rejects.toMatchObject({ code: 'INVALID_PAYMENT_REQUEST' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(['2026-12-07T02:59:59Z', '2026-12-09T03:00:00Z'])('rejects an invalid checkout window %s', async expiresAt => {
    const fetcher = vi.fn();
    await expect(createKomojuPaymentGateway(options(fetcher)).createCheckout({ ...input(), expiresAt }))
      .rejects.toMatchObject({ code: 'PAYMENT_WINDOW_INVALID' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    'http://komoju.com/s/session', 'https://komoju.com.evil.example.invalid/s/session',
    'https://user:pass@komoju.com/s/session', 'https://komoju.com:444/s/session',
  ])('does not expose an untrusted checkout URL %s', async session_url => {
    const fetcher = vi.fn(async () => json({ ...session(), session_url }));
    await expect(createKomojuPaymentGateway(options(fetcher)).createCheckout(input()))
      .rejects.toMatchObject({ code: 'PAYMENT_RESULT_UNKNOWN' });
  });

  it.each([
    { amount: 1 }, { currency: 'USD' }, { status: 'completed' }, { expired: true },
    { metadata: { ...session().metadata, store_id: 'other-store' } },
    { metadata: { ...session().metadata, attempt_id: 'other-attempt' } },
  ])('rejects a returned session that does not match the saved attempt %o', async extra => {
    const fetcher = vi.fn(async () => json({ ...session(), ...extra }));
    await expect(createKomojuPaymentGateway(options(fetcher)).createCheckout(input()))
      .rejects.toMatchObject({ code: 'PAYMENT_RESULT_UNKNOWN' });
  });

  it('never automatically repeats an unknown POST and does not expose provider error bodies', async () => {
    const fetcher = vi.fn(async () => json({ error: 'credential=' + secretKey }, 503));
    const error = await createKomojuPaymentGateway(options(fetcher)).createCheckout(input()).catch(e => e);
    expect(error).toMatchObject({ code: 'PAYMENT_RESULT_UNKNOWN', statusCode: 503 });
    expect(error.message).not.toContain(secretKey);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('bounds a stalled fetch and a stalled body even when a transport ignores abort', async () => {
    const never = vi.fn(() => new Promise<Response>(() => {}));
    await expect(createKomojuPaymentGateway(options(never, { timeoutMs: 10 })).createCheckout(input()))
      .rejects.toMatchObject({ code: 'PAYMENT_RESULT_UNKNOWN' });
    const body = vi.fn(async () => new Response(new ReadableStream({ start() {} })));
    await expect(createKomojuPaymentGateway(options(body, { timeoutMs: 10 })).createCheckout(input()))
      .rejects.toMatchObject({ code: 'PAYMENT_RESULT_UNKNOWN' });
  });
});

describe('KOMOJU payment webhook verification', () => {
  it('verifies the original bytes and authenticated canonical payment before returning paid', async () => {
    const fetcher = vi.fn(async () => json(paidSession()));
    const body = raw(notification());
    expect(await createKomojuPaymentGateway(options(fetcher)).verifyWebhook(body, headers(body))).toEqual({
      provider: 'komoju', eventId: 'event-fixture-123', reservationId, storeId: 'demo-store',
      sessionId: 'session-fixture-123', status: 'paid', amountYen: 1200, currency: 'JPY', occurredAt: instant,
      attemptId: 'attempt-fixture-123', method: 'card',
    });
    expect(fetcher).toHaveBeenCalledWith('https://komoju.com/api/v1/sessions/session-fixture-123',
      expect.objectContaining({ method: 'GET', redirect: 'error',
        headers: expect.objectContaining({ authorization: 'Basic ' + Buffer.from(secretKey + ':').toString('base64') }) }));
  });

  it('does not normalize JSON whitespace before validating the HMAC', async () => {
    const fetcher = vi.fn(async () => json(paidSession()));
    const body = Buffer.from(JSON.stringify(notification(), null, 2));
    expect((await createKomojuPaymentGateway(options(fetcher)).verifyWebhook(body, headers(body)))?.status).toBe('paid');
    await expect(createKomojuPaymentGateway(options(fetcher)).verifyWebhook(raw(notification()), headers(body)))
      .rejects.toMatchObject({ code: 'PAYMENT_SIGNATURE_INVALID' });
  });

  it.each(['missing', 'invalid', 'wrong-secret', 'array', 'duplicate-case'])('rejects %s signature before any provider fetch', async kind => {
    const fetcher = vi.fn();
    const body = raw(notification());
    const signature = headers(body)['x-komoju-signature'];
    const requestHeaders = kind === 'missing' ? {}
      : kind === 'invalid' ? { 'x-komoju-signature': 'malformed' }
      : kind === 'wrong-secret' ? { 'x-komoju-signature': '0'.repeat(64) }
      : kind === 'array' ? { 'x-komoju-signature': [signature] }
      : { 'x-komoju-signature': signature, 'X-Komoju-Signature': signature };
    await expect(createKomojuPaymentGateway(options(fetcher)).verifyWebhook(body, requestHeaders))
      .rejects.toMatchObject({ code: 'PAYMENT_SIGNATURE_INVALID', statusCode: 401 });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('ignores unrelated validly signed events and non-session payments', async () => {
    const fetcher = vi.fn();
    const gateway = createKomojuPaymentGateway(options(fetcher));
    for (const value of [notification('payment.authorized'), { ...notification(), data: { ...payment(), session: null } }]) {
      const body = raw(value);
      expect(await gateway.verifyWebhook(body, headers(body))).toBeNull();
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('does not import other orders on the same merchant account', async () => {
    const canonical = paidSession(); canonical.metadata.integration = 'other-website';
    const fetcher = vi.fn(async () => json(canonical)); const body = raw(notification());
    expect(await createKomojuPaymentGateway(options(fetcher)).verifyWebhook(body, headers(body))).toBeNull();
  });

  it('ignores a stale event for an older payment attempt', async () => {
    const canonical = paidSession(); canonical.payment.id = 'newer-payment';
    const fetcher = vi.fn(async () => json(canonical)); const body = raw(notification());
    expect(await createKomojuPaymentGateway(options(fetcher)).verifyWebhook(body, headers(body))).toBeNull();
  });

  it.each(['authorized', 'pending'])('never treats a completed session with %s payment as paid', async status => {
    const canonical = paidSession(); canonical.payment.status = status;
    const fetcher = vi.fn(async () => json(canonical)); const body = raw(notification());
    await expect(createKomojuPaymentGateway(options(fetcher)).verifyWebhook(body, headers(body)))
      .rejects.toMatchObject({ code: 'PAYMENT_VERIFICATION_PENDING' });
  });

  it.each(['currency', 'total', 'order', 'session', 'method'])('rejects a %s mismatch from canonical verification', async kind => {
    const canonical = paidSession();
    if (kind === 'currency') canonical.payment.currency = 'USD';
    if (kind === 'total') canonical.payment.total = 1100;
    if (kind === 'order') canonical.payment.external_order_num = 'other-order';
    if (kind === 'session') canonical.payment.session = 'other-session';
    if (kind === 'method') canonical.payment.payment_details.type = 'paypay';
    const fetcher = vi.fn(async () => json(canonical)); const body = raw(notification());
    await expect(createKomojuPaymentGateway(options(fetcher)).verifyWebhook(body, headers(body)))
      .rejects.toMatchObject({ code: 'INVALID_PAYMENT_EVENT' });
  });

  it('does not accept webhook-provided paid status when the merchant-scoped GET fails', async () => {
    const fetcher = vi.fn(async () => json({ error: 'not owned by this merchant' }, 404));
    const body = raw(notification());
    await expect(createKomojuPaymentGateway(options(fetcher)).verifyWebhook(body, headers(body)))
      .rejects.toMatchObject({ code: 'PAYMENT_VERIFICATION_PENDING' });
  });

  it('returns full refunds only and requires explicit review for partial refunds', async () => {
    const canonical = paidSession(); canonical.payment.status = 'refunded'; canonical.payment.amount_refunded = 1200;
    const body = raw(notification('payment.refunded'));
    const full = vi.fn(async () => json(canonical));
    expect((await createKomojuPaymentGateway(options(full)).verifyWebhook(body, headers(body)))?.status).toBe('refunded');
    canonical.payment.amount_refunded = 100;
    const partial = vi.fn(async () => json(canonical));
    await expect(createKomojuPaymentGateway(options(partial)).verifyWebhook(body, headers(body)))
      .rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
  });
});

describe('payment transport validation', () => {
  it('validates internal checkout and verified-event shapes without trusting a browser flag', () => {
    expect(() => assertPaymentCheckout(input())).not.toThrow();
    expect(() => assertPaymentCheckout({ ...input(), reservationId: '../other' })).toThrow();
    expect(() => assertVerifiedPaymentEvent({ paid: true } as never)).toThrow();
    expect(() => assertVerifiedPaymentEvent({
      provider: 'komoju', eventId: 'e', reservationId, storeId: 'demo-store', sessionId: 's',
      status: 'paid', amountYen: 1200, currency: 'JPY', occurredAt: instant, attemptId: 'invalid space',
    })).toThrow();
  });
});
