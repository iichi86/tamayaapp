import { createHmac, timingSafeEqual } from 'node:crypto';
import { DomainError } from '../types.js';
import type { CheckoutSession, PaymentMethod } from '../../../shared/commerce.js';

export interface CreatePaymentCheckout {
  reservationId: string;
  storeId: string;
  amountYen: number;
  method: PaymentMethod;
  returnUrl: string;
  expiresAt: string;
  idempotencyKey: string;
}

/** Returned only after the gateway has verified the original webhook and payment. */
export interface VerifiedPaymentEvent {
  provider: string;
  eventId: string;
  reservationId: string;
  storeId: string;
  sessionId: string;
  status: 'paid' | 'failed' | 'expired' | 'refunded';
  amountYen: number;
  currency: 'JPY';
  occurredAt: string;
  attemptId?: string;
  method?: PaymentMethod;
}

export type PaymentWebhookHeaders = Record<string, string | string[] | undefined>;

/**
 * No client return URL, browser redirect, or caller-supplied paid flag is evidence
 * of payment. Implementations must verify provider messages before returning an
 * event, outside a database transaction. The reservation database then checks
 * its saved provider/session/order/store/JPY amount and event idempotency.
 */
export interface PaymentGateway {
  readonly provider: string;
  readonly ready: boolean;
  readonly methods: readonly PaymentMethod[];
  createCheckout(input: CreatePaymentCheckout): Promise<CheckoutSession>;
  verifyWebhook(rawBody: Uint8Array, headers: PaymentWebhookHeaders): Promise<VerifiedPaymentEvent | null>;
}

function unavailable(): never {
  throw new DomainError('PAYMENTS_NOT_CONFIGURED', 503, 'オンライン先払いは準備中です。お店へお問い合わせください。');
}

/** Production defaults to closed until an actual online merchant is configured. */
export function disabledPaymentGateway(): PaymentGateway {
  return {
    provider: 'disabled',
    ready: false,
    methods: [],
    createCheckout: async () => unavailable(),
    verifyWebhook: async () => unavailable(),
  };
}

export function assertPaymentCheckout(input: CreatePaymentCheckout): void {
  if (!input || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.reservationId)
    || !/^[A-Za-z0-9_-]{1,64}$/.test(input.storeId)
    || !Number.isSafeInteger(input.amountYen) || input.amountYen <= 0 || input.amountYen > 100_000_000
    || !['card', 'paypay'].includes(input.method)
    || !Number.isFinite(new Date(input.expiresAt).getTime())
    || !/^[A-Za-z0-9._:-]{8,128}$/.test(input.idempotencyKey)) {
    throw new DomainError('INVALID_PAYMENT_REQUEST', 400, '決済内容を確認してください。');
  }
}

export function assertVerifiedPaymentEvent(event: VerifiedPaymentEvent): void {
  if (!event || !/^[a-z][a-z0-9_-]{0,31}$/.test(event.provider)
    || !/^[A-Za-z0-9._:-]{1,200}$/.test(event.eventId)
    || !/^[A-Za-z0-9._:-]{1,200}$/.test(event.sessionId)
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(event.reservationId)
    || !/^[A-Za-z0-9_-]{1,64}$/.test(event.storeId)
    || !['paid', 'failed', 'expired', 'refunded'].includes(event.status)
    || event.currency !== 'JPY'
    || (event.attemptId !== undefined && !/^[A-Za-z0-9._:-]{8,128}$/.test(event.attemptId))
    || (event.method !== undefined && !['card', 'paypay'].includes(event.method))
    || !Number.isSafeInteger(event.amountYen) || event.amountYen <= 0 || event.amountYen > 100_000_000
    || !Number.isFinite(new Date(event.occurredAt).getTime())) {
    throw new DomainError('INVALID_PAYMENT_EVENT', 400, '決済通知を確認できませんでした。');
  }
}

export interface KomojuGatewayOptions {
  /** Known sk_test_ keys are rejected even if liveApproved was set by mistake. */
  secretKey?: string;
  webhookSecret?: string;
  /** The HTTPS origin owned by this store's API, never taken from a request. */
  returnOrigin?: string;
  /** Must be set only after this merchant's live online contract is confirmed. */
  liveApproved?: boolean;
  /** Only the methods actually approved for that online merchant. No default. */
  approvedMethods?: readonly PaymentMethod[];
  fetchImpl?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
}

type JsonRecord = Record<string, unknown>;
const KOMOJU_API = 'https://komoju.com/api/v1';
const INTEGRATION = 'tamaya_pickup_v1';
const MAX_PROVIDER_BYTES = 128 * 1024;
const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(value);
const record = (value: unknown): value is JsonRecord => !!value && typeof value === 'object' && !Array.isArray(value);
const validDate = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(new Date(value).getTime());
const providerType = (method: PaymentMethod) => method === 'card' ? 'credit_card' : 'paypay';
const providerFailure = (post: boolean) => new DomainError(
  post ? 'PAYMENT_RESULT_UNKNOWN' : 'PAYMENT_VERIFICATION_PENDING', 503,
  post ? '決済画面の準備結果を確認中です。繰り返し申し込まず、お店へお問い合わせください。'
    : '決済結果を確認中です。しばらくしてから確認してください。',
);
const invalidEvent = () => new DomainError('INVALID_PAYMENT_EVENT', 400, '決済通知を確認できませんでした。');

function singleHeader(headers: PaymentWebhookHeaders, name: string): string | null {
  const values = Object.entries(headers).filter(([key]) => key.toLowerCase() === name);
  if (values.length !== 1 || typeof values[0][1] !== 'string') return null;
  return values[0][1];
}

function httpsOrigin(value: string | undefined): string | null {
  try {
    const url = new URL(value ?? '');
    return url.protocol === 'https:' && !url.username && !url.password && !url.hash
      && url.origin === value ? url.origin : null;
  } catch { return null; }
}

function hostedUrl(value: unknown): value is string {
  try {
    if (typeof value !== 'string' || value.length > 4096) return false;
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'komoju.com' && !url.port
      && !url.username && !url.password && !url.hash;
  } catch { return false; }
}

/**
 * Candidate hosted-checkout adapter, based on KOMOJU's official Node/Ruby SDK
 * and WooCommerce webhook verifier. It is not a PayCAS/AirPAY terminal adapter.
 *
 * No undocumented provider idempotency header is sent. The caller must first
 * persist a unique checkout attempt, and must NOT repeat POST /sessions after
 * PAYMENT_RESULT_UNKNOWN. Reconcile that attempt instead.
 */
export function createKomojuPaymentGateway(options: KomojuGatewayOptions = {}): PaymentGateway {
  const origin = httpsOrigin(options.returnOrigin);
  const methods = [...new Set(options.approvedMethods ?? [])];
  if (!options.liveApproved || !origin || !options.secretKey || !options.webhookSecret
    || /^sk_test_/i.test(options.secretKey)
    || !options.secretKey.trim() || /[\s:]/.test(options.secretKey)
    || !options.webhookSecret.trim() || options.webhookSecret.length < 16
    || !methods.length || methods.some(method => !['card', 'paypay'].includes(method))) {
    return disabledPaymentGateway();
  }
  const secret = options.webhookSecret;
  const authorization = 'Basic ' + Buffer.from(options.secretKey + ':', 'utf8').toString('base64');
  const fetcher = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => new Date());
  const timeout = Math.max(1, Math.min(options.timeoutMs ?? 10_000, 30_000));

  async function request(path: string, body?: JsonRecord): Promise<JsonRecord> {
    const post = body !== undefined;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        (async () => {
          const response = await fetcher(KOMOJU_API + path, {
            method: post ? 'POST' : 'GET', redirect: 'error', signal: controller.signal,
            headers: {
              accept: 'application/json', authorization,
              ...(post ? { 'content-type': 'application/json' } : {}),
            },
            ...(post ? { body: JSON.stringify(body) } : {}),
          });
          if (!response.ok) throw providerFailure(post);
          const declared = response.headers.get('content-length');
          if (declared && Number(declared) > MAX_PROVIDER_BYTES) throw providerFailure(post);
          if (!response.body) throw providerFailure(post);
          const reader = response.body.getReader();
          const cancelBody = () => { void reader.cancel().catch(() => {}); };
          controller.signal.addEventListener('abort', cancelBody, { once: true });
          const chunks: Uint8Array[] = [];
          let size = 0;
          try {
            for (;;) {
              const part = await reader.read();
              if (part.done) break;
              size += part.value.byteLength;
              if (size > MAX_PROVIDER_BYTES) { controller.abort(); throw providerFailure(post); }
              chunks.push(part.value);
            }
          } finally {
            controller.signal.removeEventListener('abort', cancelBody);
            reader.releaseLock();
          }
          if (controller.signal.aborted) throw providerFailure(post);
          const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!record(parsed)) throw providerFailure(post);
          return parsed;
        })(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => { controller.abort(); reject(providerFailure(post)); }, timeout);
        }),
      ]);
    } catch { throw providerFailure(post); }
    finally { clearTimeout(timer); }
  }

  function metadata(session: JsonRecord) {
    if (!record(session.metadata) || session.metadata.integration !== INTEGRATION) return null;
    const data = session.metadata;
    if (typeof data.reservation_id !== 'string' || typeof data.store_id !== 'string'
      || typeof data.attempt_id !== 'string' || !['card', 'paypay'].includes(String(data.method))) throw invalidEvent();
    return { reservationId: data.reservation_id, storeId: data.store_id, attemptId: data.attempt_id, method: data.method as PaymentMethod };
  }

  return Object.freeze({
    provider: 'komoju',
    ready: true,
    methods: Object.freeze(methods),
    async createCheckout(input: CreatePaymentCheckout): Promise<CheckoutSession> {
      assertPaymentCheckout(input);
      if (!methods.includes(input.method)) throw new DomainError('PAYMENT_METHOD_UNAVAILABLE', 409, 'この支払い方法は現在ご利用いただけません。');
      let returnUrl: URL;
      try { returnUrl = new URL(input.returnUrl); } catch { throw new DomainError('INVALID_PAYMENT_REQUEST', 400, '決済内容を確認してください。'); }
      if (returnUrl.protocol !== 'https:' || returnUrl.origin !== origin || returnUrl.username || returnUrl.password || returnUrl.hash) {
        throw new DomainError('INVALID_PAYMENT_REQUEST', 400, '決済内容を確認してください。');
      }
      const seconds = Math.floor((new Date(input.expiresAt).getTime() - now().getTime()) / 1000);
      if (seconds < 1 || seconds > 86_400) throw new DomainError('PAYMENT_WINDOW_INVALID', 409, '支払い期限を確認してください。');
      const session = await request('/sessions', {
        mode: 'payment', amount: input.amountYen, currency: 'JPY', return_url: input.returnUrl,
        expires_in_seconds: seconds, default_locale: 'ja',
        payment_types: [providerType(input.method)],
        metadata: { integration: INTEGRATION, reservation_id: input.reservationId,
          store_id: input.storeId, attempt_id: input.idempotencyKey, method: input.method },
        payment_data: { capture: 'auto', external_order_num: input.reservationId },
      });
      try {
        const binding = metadata(session);
        if (!id(session.id) || session.resource !== 'session' || session.mode !== 'payment'
          || session.status !== 'pending' || session.expired !== false
          || session.amount !== input.amountYen || session.currency !== 'JPY'
          || session.return_url !== input.returnUrl || !hostedUrl(session.session_url)
          || !binding || binding.reservationId !== input.reservationId || binding.storeId !== input.storeId
          || binding.attemptId !== input.idempotencyKey || binding.method !== input.method) {
          throw providerFailure(true);
        }
        return { id: session.id, url: session.session_url, expiresAt: input.expiresAt };
      } catch { throw providerFailure(true); }
    },
    async verifyWebhook(rawBody: Uint8Array, headers: PaymentWebhookHeaders): Promise<VerifiedPaymentEvent | null> {
      const signature = singleHeader(headers, 'x-komoju-signature');
      if (!(rawBody instanceof Uint8Array) || !rawBody.byteLength || rawBody.byteLength > 64 * 1024
        || !signature || !/^[0-9a-f]{64}$/i.test(signature)) {
        throw new DomainError('PAYMENT_SIGNATURE_INVALID', 401, '決済通知の署名を確認できませんでした。');
      }
      const expected = createHmac('sha256', secret).update(rawBody).digest();
      if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {
        throw new DomainError('PAYMENT_SIGNATURE_INVALID', 401, '決済通知の署名を確認できませんでした。');
      }
      let event: unknown;
      try { event = JSON.parse(Buffer.from(rawBody).toString('utf8')); } catch { throw invalidEvent(); }
      if (!record(event) || event.resource !== 'event' || !id(event.id) || typeof event.type !== 'string'
        || !validDate(event.created_at)) throw invalidEvent();
      const accepted = new Set(['payment.captured', 'payment.failed', 'payment.cancelled', 'payment.expired', 'payment.refunded']);
      if (!accepted.has(event.type)) return null;
      if (!record(event.data) || event.data.resource !== 'payment' || !id(event.data.id)) throw invalidEvent();
      if (event.data.session === null || event.data.session === undefined) return null;
      if (!id(event.data.session)) throw invalidEvent();
      // The configured secret API key is scoped to this merchant. Never trust
      // a webhook's claimed merchant or paid state without this canonical GET.
      const session = await request('/sessions/' + encodeURIComponent(event.data.session));
      const binding = metadata(session);
      if (!binding) return null; // Other online orders owned by this merchant.
      if (session.id !== event.data.session || session.resource !== 'session' || session.mode !== 'payment'
        || session.currency !== 'JPY' || !Number.isSafeInteger(session.amount)
        || !record(session.payment) || !id(session.payment.id) || session.payment.resource !== 'payment') throw invalidEvent();
      const payment = session.payment;
      if (payment.id !== event.data.id) return null; // A stale event for an older payment attempt.
      if (payment.session !== session.id || payment.currency !== 'JPY'
        || payment.external_order_num !== binding.reservationId
        || event.data.external_order_num !== binding.reservationId
        || payment.total !== session.amount || event.data.total !== session.amount
        || event.data.currency !== 'JPY' || !record(payment.payment_details)
        || payment.payment_details.type !== providerType(binding.method) || !methods.includes(binding.method)) throw invalidEvent();
      let status: VerifiedPaymentEvent['status'];
      if (event.type === 'payment.captured') {
        if (session.status !== 'completed' || payment.status !== 'captured' || !validDate(payment.captured_at)
          || payment.amount_refunded !== 0) throw providerFailure(false);
        status = 'paid';
      } else if (event.type === 'payment.refunded') {
        if (payment.status !== 'refunded' || payment.amount_refunded !== payment.total) {
          throw new DomainError('PAYMENT_REVIEW_REQUIRED', 409, '返金内容を店舗で確認する必要があります。');
        }
        status = 'refunded';
      } else if (event.type === 'payment.expired') {
        if (payment.status !== 'expired') return null;
        status = 'expired';
      } else {
        if (!['failed', 'cancelled'].includes(String(payment.status))) return null;
        status = 'failed';
      }
      const verified: VerifiedPaymentEvent = {
        provider: 'komoju', eventId: event.id, ...binding, sessionId: session.id as string,
        status, amountYen: session.amount as number, currency: 'JPY', occurredAt: event.created_at,
      };
      assertVerifiedPaymentEvent(verified);
      return verified;
    },
  });
}
