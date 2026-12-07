import type { FastifyInstance, FastifyRequest } from 'fastify';
import type {
  CommerceCapabilities, DecidePickupReservation, PaymentMethod, RegisterPushDevice,
  RequestPickupReservation, SavePickupOffer, TimeSaleInput,
} from '../../../shared/commerce.js';
import { commerceRoutes } from '../../../shared/commerce.js';
import { DomainError } from '../types.js';
import type { PostgresCommerceDatabase } from './commerceDatabase.js';
import { disabledPaymentGateway, type PaymentGateway } from './paymentGateway.js';
import type { ProductionIdentity, ProductionMutation } from './types.js';

type Repository = Pick<PostgresCommerceDatabase,
  'schemaReady' | 'listOffers' | 'saveOffer' | 'requestReservation' | 'listReservations'
  | 'decideReservation' | 'collectReservation' | 'prepareCheckout' | 'attachCheckout'
  | 'markCheckoutUnknown' | 'applyPaymentEvent' | 'registerPushDevice' | 'unregisterPushDevice' | 'announceTimeSale'>;
export interface CommerceRuntimeOptions {
  db: Repository;
  gateway?: PaymentGateway;
  reservationsEnabled?: boolean;
  pushEnabled?: boolean;
  returnOrigin?: string;
  onQueued?: () => void | Promise<void>;
}
interface RouteOptions {
  runtime?: CommerceRuntimeOptions;
  storeId: string;
  configuredStore(request: FastifyRequest): string;
  identity(request: FastifyRequest): Promise<ProductionIdentity>;
  staff(request: FastifyRequest): Promise<ProductionIdentity>;
  mutation(request: FastifyRequest, actor: ProductionIdentity): ProductionMutation;
}
const base = '/v1/stores/:storeId';
const str = (maxLength: number, minLength = 0) => ({ type: 'string', minLength, maxLength });
const integer = { type: 'integer', minimum: 1, maximum: 100_000_000 };
const identifier = { type: 'string', pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' };
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const params = (extra: Record<string, unknown> = {}) => object({ storeId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' }, ...extra });
const offerFields = { name: str(80, 1), description: str(1000), priceYen: integer, published: { type: 'boolean' } };
const unavailable = (): never => { throw new DomainError('COMMERCE_NOT_READY', 503, 'お取り置きは現在準備中です。'); };
const pathParams = (request: FastifyRequest) => request.params as { storeId: string; id: string; installationId: string };

/** Existing Firebase identity/staff/idempotency checks are reused, never bypassed. */
export async function registerCommerceRoutes(app: FastifyInstance, options: RouteOptions): Promise<void> {
  const runtime = options.runtime;
  const gateway = runtime?.gateway ?? disabledPaymentGateway();
  let returnOrigin: string | null = null;
  try {
    if (runtime?.returnOrigin) {
      const url = new URL(runtime.returnOrigin);
      if (url.protocol === 'https:' && !url.username && !url.password && url.origin === runtime.returnOrigin) returnOrigin = url.origin;
    }
  } catch { /* A missing or invalid payment return origin keeps checkout closed. */ }
  async function capabilities(request: FastifyRequest): Promise<CommerceCapabilities> {
    options.configuredStore(request);
    const schemaReady = Boolean(runtime && await runtime.db.schemaReady());
    const methods = gateway.ready ? [...new Set(gateway.methods)].filter(method => method === 'card' || method === 'paypay') : [];
    const paymentsReady = schemaReady && gateway.ready && methods.length > 0 && Boolean(returnOrigin);
    const reservationsEnabled = schemaReady && runtime?.reservationsEnabled === true && paymentsReady;
    return {
      schemaReady, reservationsEnabled, paymentsReady,
      pushEnabled: schemaReady && runtime?.pushEnabled === true,
      paymentMethods: paymentsReady ? methods : [],
      unavailableReason: reservationsEnabled ? null : 'お取り置きは現在準備中です。',
    };
  }
  async function database(request: FastifyRequest): Promise<Repository> {
    options.configuredStore(request);
    if (!runtime || !await runtime.db.schemaReady()) unavailable();
    return runtime!.db;
  }
  async function orders(request: FastifyRequest): Promise<Repository> {
    if (!(await capabilities(request)).reservationsEnabled) unavailable();
    return runtime!.db;
  }
  function wakePush() {
    try {
      void Promise.resolve(runtime?.onQueued?.()).catch(() => app.log.warn({ event: 'push_wakeup_failed' }, '通知は送信待ちとして保持されています。'));
    } catch { app.log.warn({ event: 'push_wakeup_failed' }, '通知は送信待ちとして保持されています。'); }
  }
  app.get(base + commerceRoutes.capabilities, { schema: { params: params() } }, capabilities);
  app.get(base + commerceRoutes.offers, { schema: { params: params() } }, async request => {
    const db = await database(request);
    return db.listOffers(options.storeId);
  });
  app.get(base + commerceRoutes.myReservations, { schema: { params: params() } }, async request => {
    const db = await database(request);
    return db.listReservations(options.storeId, await options.identity(request));
  });
  app.post(base + commerceRoutes.myReservations, {
    schema: { params: params(), body: object({
      offerId: identifier, expectedOfferVersion: integer, quantity: { type: 'integer', minimum: 1, maximum: 99 },
      desiredPickupAt: str(40, 20), note: str(500),
    }) },
  }, async request => {
    const db = await orders(request), actor = await options.identity(request);
    const result = await db.requestReservation(options.storeId, request.body as RequestPickupReservation, options.mutation(request, actor));
    wakePush(); return result;
  });
  app.post(base + commerceRoutes.myReservations + '/:id/checkout', {
    schema: { params: params({ id: identifier }), body: object({ method: { type: 'string', enum: ['card', 'paypay'] } }) },
  }, async request => {
    const db = await orders(request), actor = await options.identity(request), method = (request.body as { method: PaymentMethod }).method;
    if (!gateway.methods.includes(method)) throw new DomainError('PAYMENT_METHOD_UNAVAILABLE', 400, 'この支払い方法は現在利用できません。');
    const prepared = await db.prepareCheckout(options.storeId, pathParams(request).id, method, options.mutation(request, actor), gateway.provider);
    if ('existing' in prepared) return prepared.existing;
    try {
      const session = await gateway.createCheckout({
        reservationId: prepared.reservationId, storeId: options.storeId, amountYen: prepared.amountYen, method,
        returnUrl: returnOrigin! + '/payments/return', expiresAt: prepared.expiresAt, idempotencyKey: prepared.idempotencyKey,
      });
      return await db.attachCheckout(options.storeId, prepared.attemptId, prepared.leaseId, session, gateway.provider);
    } catch (error) {
      // The provider might have created a session even when the HTTP result is
      // unknown. Retrying this POST could create a second charge opportunity.
      try { await db.markCheckoutUnknown(options.storeId, prepared.attemptId, prepared.leaseId); } catch { /* The persisted initial attempt still prevents another POST. */ }
      throw error;
    }
  });
  app.get(base + commerceRoutes.staffOffers, { schema: { params: params() } }, async request => {
    const db = await database(request);
    return db.listOffers(options.storeId, await options.staff(request), true);
  });
  app.post(base + commerceRoutes.staffOffers, { schema: { params: params(), body: object(offerFields) } }, async request => {
    const db = await database(request), actor = await options.staff(request);
    return db.saveOffer(options.storeId, request.body as SavePickupOffer, options.mutation(request, actor));
  });
  app.put(base + commerceRoutes.staffOffers + '/:id', {
    schema: { params: params({ id: identifier }), body: object({ ...offerFields, expectedVersion: integer }) },
  }, async request => {
    const db = await database(request), actor = await options.staff(request);
    return db.saveOffer(options.storeId, { ...request.body as SavePickupOffer, id: pathParams(request).id }, options.mutation(request, actor));
  });
  app.get(base + commerceRoutes.staffReservations, { schema: { params: params() } }, async request => {
    const db = await database(request);
    return db.listReservations(options.storeId, await options.staff(request), true);
  });
  app.post(base + commerceRoutes.staffReservations + '/:id/decision', {
    schema: { params: params({ id: identifier }), body: object({ decision: { type: 'string', enum: ['approve', 'reject'] }, expectedVersion: integer }) },
  }, async request => {
    const db = await orders(request), actor = await options.staff(request);
    const result = await db.decideReservation(options.storeId, pathParams(request).id, request.body as DecidePickupReservation, options.mutation(request, actor));
    wakePush(); return result;
  });
  app.post(base + commerceRoutes.staffReservations + '/:id/collect', {
    schema: { params: params({ id: identifier }), body: object({ expectedVersion: integer }) },
  }, async request => {
    const db = await database(request), actor = await options.staff(request);
    return db.collectReservation(options.storeId, pathParams(request).id, (request.body as { expectedVersion: number }).expectedVersion, options.mutation(request, actor));
  });
  app.put(base + commerceRoutes.pushDevices, {
    schema: { params: params(), body: object({
      installationId: identifier, token: str(300, 8), platform: { type: 'string', enum: ['ios', 'android'] },
      bookingUpdates: { type: 'boolean' }, marketing: { type: 'boolean' },
    }) },
  }, async request => {
    const db = await database(request), actor = await options.identity(request);
    return db.registerPushDevice(options.storeId, request.body as RegisterPushDevice, options.mutation(request, actor));
  });
  app.delete(base + commerceRoutes.pushDevices + '/:installationId', { schema: { params: params({ installationId: identifier }) } }, async request => {
    // Off/incident mode must still allow an authenticated device to opt out.
    const db = await database(request), actor = await options.identity(request);
    return db.unregisterPushDevice(options.storeId, pathParams(request).installationId, options.mutation(request, actor));
  });
  app.post(base + commerceRoutes.timeSales, {
    schema: { params: params(), body: object({ title: str(80, 1), body: str(1000, 1) }) },
  }, async request => {
    if (!(await capabilities(request)).pushEnabled) throw new DomainError('PUSH_NOT_CONFIGURED', 503, '通知配信は現在準備中です。');
    const actor = await options.staff(request);
    const result = await runtime!.db.announceTimeSale(options.storeId, request.body as TimeSaleInput, options.mutation(request, actor));
    wakePush(); return result;
  });

  // Encapsulated parser preserves the exact signed bytes without changing the
  // existing application's JSON handling.
  await app.register(async webhook => {
    webhook.removeContentTypeParser('application/json');
    webhook.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
    webhook.post(base + '/commerce/payments/webhook', { schema: { params: params() }, bodyLimit: 128 * 1024 }, async request => {
      const db = await database(request);
      if (!gateway.ready) throw new DomainError('PAYMENTS_NOT_CONFIGURED', 503, 'オンライン先払いは現在準備中です。');
      if (!Buffer.isBuffer(request.body)) throw new DomainError('INVALID_PAYMENT_EVENT', 400, '決済通知を確認できません。');
      const event = await gateway.verifyWebhook(request.body, request.headers);
      if (!event) return { received: true, processed: false };
      if (event.storeId !== options.storeId || event.provider !== gateway.provider) throw new DomainError('PAYMENT_MISMATCH', 400, '決済通知の対象が一致しません。');
      const result = await db.applyPaymentEvent(event);
      wakePush(); return { received: true, ...result };
    });
  });
  app.get('/payments/return', async (_request, reply) => reply.type('text/html; charset=utf-8').send(
    '<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>むさしの玉屋 お支払いの確認</title><body><h1>アプリで決済状況をご確認ください</h1>'
    + '<p>この画面だけではお支払いの完了は確定しません。玉屋アプリへ戻り、お取り置き一覧を更新してください。</p>'
    + '<p><a href="tamaya-members://pickup">玉屋アプリへ戻る</a></p></body></html>'));
}
