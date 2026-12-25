import type { FastifyInstance, FastifyRequest } from 'fastify';
import type {
  CommerceCapabilities, DecidePickupReservation, RegisterPushDevice,
  RequestPickupReservation, SavePickupOffer, TimeSaleInput, PushTestCategory, StaffReservationPageInput, SetReservationAutoCancelPaused,
} from '../../../shared/commerce.js';
import { commerceRoutes, PICKUP_POLICY_VERSION, PICKUP_LIFECYCLE_VERSION } from '../../../shared/commerce.js';
import { emptyMenuLayout, MENU_LAYOUT_MAX_OFFERS, MENU_LAYOUT_MAX_SECTIONS, MENU_LAYOUT_TITLE_LENGTH, MENU_LAYOUT_DESCRIPTION_LENGTH, type SaveMenuLayout } from '../../../shared/menuLayout.js';
import { DomainError } from '../types.js';
import type { PostgresCommerceDatabase } from './commerceDatabase.js';
import type { ProductionIdentity, ProductionMutation } from './types.js';
import { validWebPushSubscription } from './webPush.js';

type Repository = Pick<PostgresCommerceDatabase,
  'schemaReady' | 'listOffers' | 'saveOffer' | 'requestReservation' | 'listReservations'
  | 'decideReservation' | 'collectReservation' | 'registerPushDevice' | 'unregisterPushDevice' | 'announceTimeSale'
  | 'chatSchemaReady' | 'listReservationMessages' | 'sendReservationMessage' | 'queuePushTest' | 'getPushTest'>
  & Partial<Pick<PostgresCommerceDatabase, 'lifecycleSchemaReady' | 'getStaffDashboard' | 'listStaffReservationsPage' | 'getStaffReservation' | 'setReservationAutoCancelPaused' | 'noticePushSchemaReady' | 'saveNoticeAndNotify'
    | 'menuLayoutSchemaReady' | 'getMenuLayout' | 'saveMenuLayout' | 'webPushSchemaReady'>>;
export interface CommerceRuntimeOptions {
  db: Repository;
  reservationsEnabled?: boolean;
  pushEnabled?: boolean;
  webPush?: { enabled: boolean; publicKey?: string };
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
  async function capabilities(request: FastifyRequest): Promise<CommerceCapabilities> {
    options.configuredStore(request);
    const schemaReady = Boolean(runtime && await runtime.db.schemaReady());
    const reservationsEnabled = schemaReady && runtime?.reservationsEnabled === true;
    const webPushReady = schemaReady && runtime?.webPush?.enabled === true && Boolean(runtime.webPush.publicKey)
      && Boolean(await runtime.db.webPushSchemaReady?.());
    return {
      schemaReady, reservationsEnabled, paymentMode: 'in_store',
      pushEnabled: schemaReady && runtime?.pushEnabled === true,
      pushTestEnabled: schemaReady && (runtime?.pushEnabled === true || webPushReady),
      noticePushEnabled: schemaReady && (runtime?.pushEnabled === true || webPushReady) && Boolean(await runtime!.db.noticePushSchemaReady?.()),
      ...(runtime?.webPush ? { webPushVersion: 1, webPushReady,
        ...(webPushReady ? { webPushPublicKey: runtime.webPush.publicKey } : {}) } : {}),
      menuLayoutReady: schemaReady && Boolean(await runtime?.db.menuLayoutSchemaReady?.()),
      chatEnabled: schemaReady && Boolean(await runtime?.db.chatSchemaReady()),
      pickupLifecycleReady: schemaReady && Boolean(await runtime?.db.lifecycleSchemaReady?.()),
      pickupLifecycleVersion: PICKUP_LIFECYCLE_VERSION, pickupPolicyVersion: PICKUP_POLICY_VERSION,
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
  async function chatDatabase(request: FastifyRequest): Promise<Repository> {
    const db = await database(request);
    if (!await db.chatSchemaReady()) throw new DomainError('CHAT_NOT_READY', 503, '取り置きのメッセージは現在準備中です。');
    return db;
  }
  async function lifecycleDatabase(request: FastifyRequest) {
    const db = await database(request);
    if (!db.lifecycleSchemaReady || !await db.lifecycleSchemaReady() || !db.getStaffDashboard || !db.listStaffReservationsPage || !db.setReservationAutoCancelPaused) {
      throw new DomainError('PICKUP_LIFECYCLE_NOT_READY', 503, '取り置きの時間管理は準備中です。');
    }
    return db as Repository & Required<Pick<Repository, 'getStaffDashboard' | 'listStaffReservationsPage' | 'setReservationAutoCancelPaused'>>;
  }
  function wakePush() {
    try {
      void Promise.resolve(runtime?.onQueued?.()).catch(() => app.log.warn({ event: 'push_wakeup_failed' }, '通知は送信待ちとして保持されています。'));
    } catch { app.log.warn({ event: 'push_wakeup_failed' }, '通知は送信待ちとして保持されています。'); }
  }
  app.get(base + commerceRoutes.capabilities, { schema: { params: params() } }, capabilities);
  app.get(base + commerceRoutes.menuLayout, { schema: { params: params() } }, async request => {
    options.configuredStore(request);
    if (!runtime?.db.getMenuLayout || !await runtime.db.menuLayoutSchemaReady?.()) return emptyMenuLayout();
    return runtime.db.getMenuLayout(options.storeId);
  });
  app.get(base + commerceRoutes.staffMenuLayout, { schema: { params: params() } }, async request => {
    options.configuredStore(request);
    const actor = await options.staff(request);
    if (!runtime?.db.getMenuLayout || !await runtime.db.menuLayoutSchemaReady?.()) return emptyMenuLayout();
    return runtime.db.getMenuLayout(options.storeId, actor, true);
  });
  app.put(base + commerceRoutes.staffMenuLayout, {
    bodyLimit: 256 * 1024,
    schema: { params: params(), body: object({ expectedVersion: { type: 'integer', minimum: 0, maximum: 2_147_483_646 },
      unassignedColumns: { type: 'integer', enum: [1, 2, 3] }, sections: { type: 'array', maxItems: MENU_LAYOUT_MAX_SECTIONS,
        items: object({ id: identifier, title: str(MENU_LAYOUT_TITLE_LENGTH, 1), description: str(MENU_LAYOUT_DESCRIPTION_LENGTH),
          columns: { type: 'integer', enum: [1, 2, 3] }, offerIds: { type: 'array', maxItems: MENU_LAYOUT_MAX_OFFERS, uniqueItems: true, items: identifier } }) } }) },
  }, async request => {
    options.configuredStore(request);
    const actor = await options.staff(request);
    if (!runtime?.db.saveMenuLayout || !await runtime.db.menuLayoutSchemaReady?.()) {
      throw new DomainError('MENU_LAYOUT_NOT_READY', 503, 'メニューの分類設定は現在準備中です。');
    }
    return runtime.db.saveMenuLayout(options.storeId, request.body as SaveMenuLayout, options.mutation(request, actor));
  });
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
      desiredPickupAt: str(40, 20), note: str(500), customerName: str(80, 1), customerPhone: str(64, 1),
      acceptedPickupPolicyVersion: str(128, 1),
    }, ['offerId','expectedOfferVersion','quantity','desiredPickupAt','note','customerName','customerPhone']) },
  }, async request => {
    const db = await orders(request), actor = await options.identity(request);
    const input = request.body as RequestPickupReservation;
    if (input.acceptedPickupPolicyVersion !== undefined) {
      if (input.acceptedPickupPolicyVersion !== PICKUP_POLICY_VERSION) throw new DomainError('PICKUP_POLICY_REQUIRED', 409, '最新の取り置きルールを確認して同意してください。');
      await lifecycleDatabase(request);
    }
    const result = await db.requestReservation(options.storeId, request.body as RequestPickupReservation, options.mutation(request, actor));
    wakePush(); return result;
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
  app.get(base + commerceRoutes.staffDashboard, { schema: { params: params() } }, async request => {
    const actor = await options.staff(request), db = await lifecycleDatabase(request);
    return db.getStaffDashboard(options.storeId, actor);
  });
  app.get(base + commerceRoutes.staffReservations + '/page', {
    schema: { params: params(), querystring: object({ filter: { type: 'string', enum: ['all','requested','approved','today','overdue','held','history'] }, cursor: str(512,1) }, ['filter']) },
  }, async request => {
    const actor = await options.staff(request), db = await lifecycleDatabase(request);
    return db.listStaffReservationsPage(options.storeId, actor, request.query as StaffReservationPageInput);
  });
  app.get(base + commerceRoutes.staffReservations + '/:id', { schema: { params: params({ id: identifier }) } }, async request => {
    const actor = await options.staff(request), db = await database(request);
    if (!db.getStaffReservation) throw new DomainError('PICKUP_LIFECYCLE_NOT_READY', 503, '取り置きの時間管理は準備中です。');
    return db.getStaffReservation(options.storeId, pathParams(request).id, actor);
  });
  app.post(base + commerceRoutes.staffReservations + '/:id/auto-cancel', {
    schema: { params: params({ id: identifier }), body: object({ expectedVersion: integer, paused: { type: 'boolean' }, confirmImmediateCancel: { type: 'boolean' } }, ['expectedVersion','paused']) },
  }, async request => {
    const actor = await options.staff(request), db = await lifecycleDatabase(request);
    const result = await db.setReservationAutoCancelPaused(options.storeId, pathParams(request).id, request.body as SetReservationAutoCancelPaused, options.mutation(request, actor));
    wakePush(); return result;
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
    const result = await db.collectReservation(options.storeId, pathParams(request).id, (request.body as { expectedVersion: number }).expectedVersion, options.mutation(request, actor));
    wakePush(); return result;
  });
  for (const staffView of [false, true]) {
    const path = base + (staffView ? commerceRoutes.staffReservations : commerceRoutes.myReservations) + '/:id/messages';
    app.get(path, { schema: { params: params({ id: identifier }), querystring: object({ before: identifier }, []) } }, async request => {
      const db = await chatDatabase(request);
      const actor = await (staffView ? options.staff(request) : options.identity(request));
      const before = (request.query as { before?: string }).before;
      return db.listReservationMessages(options.storeId, pathParams(request).id, actor, staffView, before);
    });
    app.post(path, { schema: { params: params({ id: identifier }), body: object({ text: str(1000, 1) }) } }, async request => {
      const text = (request.body as { text: string }).text.trim();
      if (!text || text.includes('\0')) throw new DomainError('INVALID_REQUEST', 400, 'メッセージは1〜1000文字で入力してください。');
      const db = await chatDatabase(request);
      const actor = await (staffView ? options.staff(request) : options.identity(request));
      const result = await db.sendReservationMessage(options.storeId, pathParams(request).id, text, options.mutation(request, actor), staffView);
      wakePush(); return result;
    });
  }
  app.put(base + commerceRoutes.pushDevices, {
    schema: { params: params(), body: { ...object({
      installationId: identifier, token: str(300, 8), platform: { type: 'string', enum: ['ios', 'android', 'web'] },
      subscription: object({ endpoint: str(4096, 20), expirationTime: { anyOf: [{ type: 'null' }, { type: 'integer', minimum: 1 }] },
        keys: object({ p256dh: str(128, 20), auth: str(128, 10) }) }, ['endpoint', 'keys']), bindingId: identifier,
      bookingUpdates: { type: 'boolean' }, marketing: { type: 'boolean' },
      notices: { type: 'boolean' },
    }, ['installationId','platform','bookingUpdates','marketing']), oneOf: [
      { properties: { platform: { const: 'web' } }, required: ['subscription', 'bindingId'], not: { required: ['token'] } },
      { properties: { platform: { enum: ['ios', 'android'] } }, required: ['token'], not: { anyOf: [{ required: ['subscription'] }, { required: ['bindingId'] }] } },
    ] } },
  }, async request => {
    const db = await database(request), actor = await options.identity(request);
    const input = request.body as RegisterPushDevice;
    if (input.platform === 'web' && !validWebPushSubscription(input.subscription)) throw new DomainError('INVALID_REQUEST', 400, '通知設定を確認してください。');
    if (input.platform === 'web' && !(await capabilities(request)).webPushReady) throw new DomainError('WEB_PUSH_NOT_READY', 503, 'Web版の通知配信は準備中です。');
    return db.registerPushDevice(options.storeId, input, options.mutation(request, actor));
  });
  app.delete(base + commerceRoutes.pushDevices + '/:installationId', { schema: { params: params({ installationId: identifier }) } }, async request => {
    // Off/incident mode must still allow an authenticated device to opt out.
    const db = await database(request), actor = await options.identity(request);
    return db.unregisterPushDevice(options.storeId, pathParams(request).installationId, options.mutation(request, actor));
  });
  app.post(base + commerceRoutes.timeSales, {
    schema: { params: params(), body: object({ title: str(80, 1), body: str(1000, 1) }) },
  }, async request => {
    const ready = await capabilities(request);
    if (!ready.pushEnabled && !ready.webPushReady) throw new DomainError('PUSH_NOT_CONFIGURED', 503, '通知配信は現在準備中です。');
    const actor = await options.staff(request);
    const result = await runtime!.db.announceTimeSale(options.storeId, request.body as TimeSaleInput, options.mutation(request, actor));
    wakePush(); return result;
  });
  app.post(base + commerceRoutes.pushTests, {
    schema: { params: params(), body: object({ installationId: identifier, category: { type: 'string', enum: ['booking', 'marketing', 'notices'] } }) },
  }, async request => {
    if (!(await capabilities(request)).pushTestEnabled) throw new DomainError('PUSH_NOT_CONFIGURED', 503, '通知配信は現在準備中です。');
    const actor = await options.identity(request);
    const input = request.body as { installationId: string; category: PushTestCategory };
    const result = await runtime!.db.queuePushTest(options.storeId, input.installationId, input.category, options.mutation(request, actor));
    wakePush(); return result;
  });
  app.get(base + commerceRoutes.pushTests + '/:id', { schema: { params: params({ id: identifier }) } }, async request => {
    // Status and opt-out remain readable during an incident that disables new sends.
    const db = await database(request);
    return db.getPushTest(options.storeId, pathParams(request).id, await options.identity(request));
  });

}
