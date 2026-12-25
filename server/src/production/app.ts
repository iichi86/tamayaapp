import { createHash } from 'node:crypto';
import Fastify, { LogController, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { DomainError } from '../types.js';
import { createMemberQr, createStableMemberQr, readMemberQr } from '../qr.js';
import { registerCommerceRoutes, type CommerceRuntimeOptions } from './commerceRoutes.js';
import type { BirthdayMonthInput, StaffRole } from '../../../shared/contracts.js';
import type { SaveStoreCalendarDay } from '../../../shared/storeCalendar.js';
import { COUPON_PRESENTATION_HEADER, SIGNUP_REWARD_VERSION } from '../../../shared/signupReward.js';
import { registerCouponPresentationCompatibility } from './couponPresentationCompatibility.js';
import { registerWebApp } from './webApp.js';
import type {
  ProductionDatabasePort, ProductionIdentity, ProductionMutation, ProductionVerifier,
} from './types.js';

export interface ProductionAppOptions {
  db: ProductionDatabasePort; verifier: ProductionVerifier; projectId: string;
  storeId: string; qrSecret: string; allowedOrigins?: string[]; localOnly?: boolean;
  authMode?: 'firebase' | 'emulator'; now?: () => Date; logger?: boolean; trustProxyHops?: number;
  commerce?: CommerceRuntimeOptions;
  webAppDirectory?: string;
}
const base = '/v1/stores/:storeId';
type Params = { storeId: string; memberId?: string; couponId?: string; id?: string; uid?: string; date?: string };
const text = (maxLength: number, minLength = 1) => ({ type: 'string', minLength, maxLength });
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: 'object', properties, required, additionalProperties: false,
});
const paramsSchema = (extra: Record<string, unknown> = {}) => object({
  storeId: { ...text(64), pattern: '^[A-Za-z0-9_-]+$' }, ...extra,
});
const noticeBody = object({ title: text(80), body: text(1000), notify: { type: 'boolean' },
  expectedVersion: { type: 'integer', minimum: 1, maximum: 2_147_483_647 } }, ['title','body']);
const purchaseBody = object({ purchaseAmountYen: { type: 'integer', minimum: 0, maximum: 100_000_000 } });
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)]));
  return value;
}
function escape(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!));
}
function page(title: string, body: string, operator: string, deletionPhone?: string): string {
  const telephone = deletionPhone?.replace(/[\s()-]/g, '');
  const contact = telephone && /^\+?[0-9]{6,15}$/.test(telephone)
    ? `<p><a href="tel:${escape(telephone)}">電話で退会・アカウント削除を依頼する</a></p>` : '';
  return `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title><style>body{margin:0;background:#f5f2e9;color:#292f2b;font:18px/1.85 system-ui,sans-serif}main{max-width:760px;margin:auto;padding:32px 24px}h1{font-size:28px;line-height:1.5}p{white-space:pre-wrap;overflow-wrap:anywhere}a{color:#234c3a}</style><main><h1>${escape(title)}</h1>${contact}<p>${escape(body)}</p><p>${escape(operator)}</p><p><a href="/privacy">プライバシーポリシー</a>　<a href="/terms">利用規約</a>　<a href="/support">お問い合わせ</a>　<a href="/account-deletion">退会・アカウント削除</a></p></main></html>`;
}

/** Also called on startup/interval so interrupted deletion resumes without a valid client token. */
export async function processDeletionJobs(
  db: ProductionDatabasePort, verifier: ProductionVerifier, expectedProjectId: string,
): Promise<{ completed: number; failed: number }> {
  const jobs = await db.pendingDeletions(expectedProjectId);
  let completed = 0, failed = 0;
  for (const job of jobs) {
    if (job.projectId !== expectedProjectId) { failed += 1; continue; }
    try { await verifier.deleteUser(job.uid); await db.completeDeletion(job.id); completed += 1; }
    catch { failed += 1; }
  }
  return { completed, failed };
}

export async function createProductionApp(options: ProductionAppOptions) {
  if (options.qrSecret.length < 32) throw new Error('QR署名用の秘密値を設定してください。');
  if (!Number.isInteger(options.trustProxyHops ?? 0) || (options.trustProxyHops ?? 0) < 0 || (options.trustProxyHops ?? 0) > 3) throw new Error('中継サーバー数の設定を確認してください。');
  const { db, verifier } = options;
  const now = options.now ?? (() => new Date());
  const app = Fastify({
    bodyLimit: 32 * 1024,
    trustProxy: options.trustProxyHops ? (_address: string, hop: number) => hop < options.trustProxyHops! : false,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
    logController: new LogController({ disableRequestLogging: true }),
    logger: options.logger ? { redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'] } : false,
  });
  registerCouponPresentationCompatibility(app);
  if (options.localOnly) app.addHook('onRequest', async (request, reply) => {
    try {
      const raw = request.headers.host;
      if (!raw) throw new Error('Missing Host');
      const host = new URL(`http://${raw}`);
      if (!['localhost', '127.0.0.1', '[::1]'].includes(host.hostname) || host.pathname !== '/' || host.username || host.password) throw new Error('Nonlocal Host');
      const origin = request.headers.origin;
      if (origin && origin !== host.origin && !options.allowedOrigins?.includes(origin)) throw new Error('Untrusted origin');
    } catch {
      return reply.code(403).send({ error: { code: 'LOCAL_TEST_ONLY', message: 'ローカル検証サーバーには、このPCの許可した接続元からアクセスしてください。' } });
    }
  });
  await app.register(cors, {
    origin: options.allowedOrigins ?? [], credentials: false,
    methods: ['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key', COUPON_PRESENTATION_HEADER], maxAge: 600,
  });
  await app.register(rateLimit, {
    // Store Wi-Fi/NAT can legitimately put several authenticated devices behind one IP.
    max: 600, timeWindow: '1 minute',
    errorResponseBuilder: () => ({ statusCode: 429, error: { code: 'RATE_LIMITED', message: '操作が続いています。少し待ってからお試しください。' } }),
  });
  app.addHook('onSend', async (request, reply, payload) => {
    const web = request.routeOptions.config as { tamayaWebApp?: boolean; tamayaWebCsp?: string };
    if (!web.tamayaWebApp || !reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('content-security-policy', web.tamayaWebApp && web.tamayaWebCsp
      ? web.tamayaWebCsp : "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    return payload;
  });
  await registerWebApp(app, options.webAppDirectory);
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof DomainError) return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
    const failure = error as { validation?: unknown; statusCode?: number; name?: string };
    if (failure.validation || [400, 413, 415].includes(failure.statusCode ?? 0)) return reply.code(failure.statusCode === 413 ? 413 : 400)
      .send({ error: { code: 'INVALID_REQUEST', message: '入力内容を確認してください。' } });
    if (failure.statusCode === 429) return reply.code(429).send({ error: { code: 'RATE_LIMITED', message: '操作が続いています。少し待ってからお試しください。' } });
    app.log.error({ event: 'production_request_failure', requestId: request.id, errorType: failure.name ?? 'UnknownError' }, '管理APIの処理に失敗しました。');
    return reply.code(500).send({ error: { code: 'INTERNAL_ERROR', message: '処理を完了できませんでした。時間をおいて再試行してください。' } });
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: { code: 'NOT_FOUND', message: '指定された操作が見つかりません。' } }));
  const params = (request: FastifyRequest) => request.params as Params;
  async function identity(request: FastifyRequest, allowUnverified = false): Promise<ProductionIdentity> {
    const storeId = params(request).storeId;
    if (storeId !== options.storeId) throw new DomainError('STORE_NOT_FOUND', 404, 'この店舗は利用できません。');
    const authorization = request.headers.authorization;
    const match = typeof authorization === 'string' && authorization.length <= 8192 ? /^Bearer ([^\s]+)$/i.exec(authorization) : null;
    if (!match) throw new DomainError('UNAUTHENTICATED', 401, 'ログインしてください。');
    let actor: ProductionIdentity;
    try { actor = await verifier.verify(match[1], { allowUnverified }); }
    catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError('UNAUTHENTICATED', 401, 'ログインを確認できません。もう一度ログインしてください。');
    }
    if (!actor.uid || actor.uid.length > 128 || actor.projectId !== options.projectId) throw new DomainError('UNAUTHENTICATED', 401, 'この店舗のログインを確認できません。');
    if (!actor.emailVerified && !allowUnverified) throw new DomainError('EMAIL_NOT_VERIFIED', 403, 'メールアドレスの確認を完了してください。');
    return actor;
  }
  async function staff(request: FastifyRequest, ownerOnly = false): Promise<ProductionIdentity> {
    const actor = await identity(request);
    const account = await db.getStaff(params(request).storeId, actor);
    if (!account?.active || (ownerOnly && account.role !== 'owner')) throw new DomainError('FORBIDDEN', 403, ownerOnly ? '店舗管理者の権限が必要です。' : 'スタッフ権限がありません。');
    return actor;
  }
  function mutation(request: FastifyRequest, actor: ProductionIdentity): ProductionMutation {
    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || !/^[A-Za-z0-9._:-]{8,128}$/.test(key)) throw new DomainError('IDEMPOTENCY_KEY_REQUIRED', 400, '操作を識別するIdempotency-Keyが必要です。');
    return { actor, idempotencyKey: key, fingerprint: createHash('sha256').update(JSON.stringify([
      request.method, request.routeOptions.url, stable(request.params), stable(request.body ?? {}),
    ])).digest('hex') };
  }
  function configuredStore(request: FastifyRequest): string {
    const storeId = params(request).storeId;
    if (storeId !== options.storeId) throw new DomainError('STORE_NOT_FOUND', 404, 'この店舗は利用できません。');
    return storeId;
  }
  app.get('/health', async (_request, reply) => {
    try {
      await db.getStore(options.storeId);
      return { status: 'ok', authMode: options.authMode ?? 'firebase', features: {
        amountlessStampReady: await db.amountlessStampReady(),
        noticeDeletion: true, embeddedMemberQr: true, operationalAudit: false,
        commerceApiVersion: 3,
        pushTestVersion: 1,
        distinctReservationNotifications: true,
        pickupLifecycleVersion: 1,
        pickupLifecycleReady: Boolean(options.commerce && await options.commerce.db.lifecycleSchemaReady?.()),
        birthdayRewardsVersion: 1,
        birthdayRewardsReady: Boolean(await db.birthdayRewardsReady?.()),
        commerceSchemaReady: Boolean(options.commerce && await options.commerce.db.schemaReady()),
        commerceChatReady: Boolean(options.commerce && await options.commerce.db.chatSchemaReady()),
        noticePushVersion: 1,
        noticePushReady: Boolean(options.commerce?.pushEnabled && await options.commerce.db.noticePushSchemaReady?.()),
        calendarVersion: 1,
        calendarReady: Boolean(await db.calendarReady?.()),
        menuLayoutVersion: 1,
        menuLayoutReady: Boolean(await options.commerce?.db.menuLayoutSchemaReady?.()),
        signupRewardsVersion: SIGNUP_REWARD_VERSION,
        signupRewardsReady: Boolean(await db.signupRewardsReady?.(options.storeId)),
      } };
    }
    catch { return reply.code(503).send({ status: 'unavailable' }); }
  });
  app.get('/', async () => ({ service: 'むさしの玉屋 会員サービス', health: '/health', privacy: '/privacy', support: '/support' }));
  for (const [route, title, field] of [
    ['/privacy', 'プライバシーポリシー', 'privacyText'], ['/terms', '会員サービス利用規約', 'termsText'], ['/support', 'お問い合わせ', 'supportText'],
  ] as const) app.get(route, async (_request, reply) => {
    const store = await db.getStore(options.storeId);
    return reply.type('text/html; charset=utf-8').send(page(`${store.name} ${title}`, store.legal[field], `会員サービス運営者：${store.operator.name}　お問い合わせ電話：${store.operator.phone}`));
  });
  app.get('/account-deletion', async (_request, reply) => {
    const store = await db.getStore(options.storeId);
    // Keep deletion and retention details tied to the existing published policy.
    const privacySections = store.legal.privacyText.split(/\n(?=[0-9]+．)/)
      .filter(section => /^(5|6|7|9|10)．/.test(section.trimStart()));
    const body = [
      `${store.name} 会員サービスの退会・アカウント削除`,
      `アプリを利用できない場合の削除依頼\nアプリへのログインや再インストールをせずに、会員サービス運営者の${store.operator.name}へ電話で退会・アカウント削除をご依頼いただけます。\nお問い合わせ電話：${store.operator.phone}\n本人確認のための手続きをご案内し、確認後に削除手続きを進めます。電話やメッセージで、パスワードや確認コードを伝えないでください。`,
      'アプリから申請する場合\n「設定」→「退会・アカウント削除」から申請できます。現在のパスワードは、アプリ内の本人確認画面に入力してください。スタッフ権限がある場合は、先にオーナーが権限を停止します。登録メールを利用できない場合も、上記の会員サービス窓口へご相談ください。',
      '削除後の利用について\n退会により、スタンプと未使用の特典は失効し、元に戻せません。アプリのアンインストールだけでは、退会・アカウント削除の申請にはなりません。',
      '削除する情報と保存期間\n認証アカウントと会員情報の削除を進めます。取り置きのお名前・電話番号・備考、取り置きのチャット、誕生月、通知の端末登録などの削除・解除と、一時的に残る記録やバックアップの取り扱いは、以下のプライバシーポリシーのとおりです。',
      privacySections.length ? privacySections.join('\n\n') : store.legal.privacyText,
      '公開中のプライバシーポリシー全文とお問い合わせ先も、下のリンクから確認できます。',
    ].join('\n\n');
    return reply.type('text/html; charset=utf-8').send(page(`${store.name} アカウント削除のご案内`, body,
      `会員サービス運営者：${store.operator.name}　お問い合わせ電話：${store.operator.phone}`, store.operator.phone));
  });
  app.get(base, { schema: { params: paramsSchema() } }, async (request) => db.getStore(configuredStore(request)));
  app.get(`${base}/notices`, { schema: { params: paramsSchema() } }, async (request) => db.listNotices(configuredStore(request)));
  app.get(`${base}/calendar`, { schema: { params: paramsSchema(), querystring: object({ month: { type: 'string', pattern: '^[0-9]{4}-(0[1-9]|1[0-2])$' } }) } }, async request => {
    const storeId = configuredStore(request);
    if (!db.getCalendarMonth) throw new DomainError('CALENDAR_NOT_READY', 503, '営業日カレンダーは準備中です。');
    return db.getCalendarMonth(storeId, (request.query as { month: string }).month);
  });
  app.put(`${base}/staff/calendar/:date`, { schema: { params: paramsSchema({ date: { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' } }),
    body: object({ expectedVersion: { type: 'integer', minimum: 0, maximum: 2_147_483_647 },
      status: { type: 'string', enum: ['default','open','closed'] },
      opensAt: { anyOf: [{ type: 'string', pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' }, { type: 'null' }] },
      closesAt: { anyOf: [{ type: 'string', pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' }, { type: 'null' }] },
      note: text(200, 0) }, ['expectedVersion','status','note']) } }, async request => {
    const actor = await staff(request);
    if (!db.saveCalendarDay) throw new DomainError('CALENDAR_NOT_READY', 503, '営業日カレンダーは準備中です。');
    return db.saveCalendarDay(params(request).storeId, params(request).date!, request.body as SaveStoreCalendarDay, mutation(request, actor));
  });
  app.get(`${base}/me`, { schema: { params: paramsSchema(), querystring: object({ include: { type: 'string', enum: ['member-qr'] } }, []) } }, async (request) => {
    const account = await db.getMe(params(request).storeId, await identity(request));
    if ((request.query as { include?: string }).include !== 'member-qr') return account;
    return { ...account, memberPresentation: account.member
      ? createStableMemberQr({ storeId: params(request).storeId, memberId: account.member.id }, options.qrSecret)
      : null };
  });
  app.post(`${base}/me/register`, {
    schema: { params: paramsSchema(), body: object({ nickname: text(20), acceptedTermsVersion: text(80), acceptedPrivacyVersion: text(80) }) },
  }, async (request) => {
    const actor = await identity(request); mutation(request, actor);
    return db.register(params(request).storeId, actor, request.body as { nickname: string; acceptedTermsVersion: string; acceptedPrivacyVersion: string });
  });
  app.patch(`${base}/me`, { schema: { params: paramsSchema(), body: object({ nickname: text(20) }) } }, async (request) => {
    const actor = await identity(request); mutation(request, actor);
    return db.updateNickname(params(request).storeId, actor, (request.body as { nickname: string }).nickname);
  });
  app.post(`${base}/me/birthday`, {
    schema: { params: paramsSchema(), body: object({ month: { type: 'integer', minimum: 1, maximum: 12 }, acceptedTermsVersion: text(80), acceptedPrivacyVersion: text(80) }) },
  }, async (request) => {
    const actor = await identity(request);
    const operation = mutation(request, actor);
    if (!db.registerBirthdayMonth) throw new DomainError('UPDATE_REQUIRED', 503, 'お誕生月特典の更新設定が未完了です。');
    return db.registerBirthdayMonth(params(request).storeId, request.body as BirthdayMonthInput, operation);
  });
  app.delete(`${base}/me`, {
    schema: { params: paramsSchema(), body: object({ confirmation: { type: 'string', const: '退会する' } }) },
  }, async (request, reply) => {
    const actor = await identity(request, true); mutation(request, actor);
    const age = Math.floor(now().getTime() / 1000) - actor.authTime;
    if (!Number.isFinite(age) || age < -60 || age > 300) throw new DomainError('RECENT_LOGIN_REQUIRED', 401, '安全のため、パスワードでもう一度本人確認をしてください。');
    await db.requestDeletion(params(request).storeId, actor);
    await processDeletionJobs(db, verifier, options.projectId);
    const status = await db.deletionStatus(actor.projectId, actor.uid);
    return reply.code(status === 'pending' ? 202 : 200).send({ status });
  });
  app.get(`${base}/me/qr`, { schema: { params: paramsSchema(), querystring: object({ format: { type: 'string', enum: ['stable-v2'] } }, []) } }, async (request) => {
    const own = await db.getMe(params(request).storeId, await identity(request));
    if (!own.member) throw new DomainError('MEMBER_NOT_FOUND', 404, '先に会員登録を完了してください。');
    const memberIdentity = { storeId: params(request).storeId, memberId: own.member.id };
    return (request.query as { format?: string }).format === 'stable-v2'
      ? createStableMemberQr(memberIdentity, options.qrSecret)
      : createMemberQr(memberIdentity, options.qrSecret, now());
  });
  app.post(`${base}/staff/resolve-qr`, { schema: { params: paramsSchema(), body: object({ qr: text(2048) }) } }, async (request) => {
    const actor = await staff(request);
    const qr = readMemberQr((request.body as { qr: string }).qr, params(request).storeId, options.qrSecret, now());
    return db.getMember(qr.storeId, qr.memberId, actor);
  });
  app.post(`${base}/staff/scan-stamp`, { schema: { params: paramsSchema(), body: object({ qr: text(2048) }) } }, async (request) => {
    const actor = await staff(request);
    const qr = readMemberQr((request.body as { qr: string }).qr, params(request).storeId, options.qrSecret, now());
    return db.grantVisitStamp(qr.storeId, qr.memberId, mutation(request, actor));
  });
  app.get(`${base}/staff/members`, { schema: { params: paramsSchema(), querystring: object({ query: text(80) }) } }, async (request) => {
    const actor = await staff(request);
    return db.listMembers(params(request).storeId, (request.query as { query: string }).query, actor);
  });
  app.get(`${base}/staff/members/:memberId`, { schema: { params: paramsSchema({ memberId: text(128) }) } }, async (request) => db.getMember(params(request).storeId, params(request).memberId!, await staff(request)));
  app.post(`${base}/staff/members/:memberId/stamps`, { schema: { params: paramsSchema({ memberId: text(128) }), body: purchaseBody } }, async (request) => {
    const actor = await staff(request);
    return db.grantStamp(params(request).storeId, params(request).memberId!, (request.body as { purchaseAmountYen: number }).purchaseAmountYen, mutation(request, actor));
  });
  app.post(`${base}/staff/members/:memberId/visit-stamp`, { schema: { params: paramsSchema({ memberId: text(128) }), body: object({}) } }, async (request) => {
    const actor = await staff(request);
    return db.grantVisitStamp(params(request).storeId, params(request).memberId!, mutation(request, actor));
  });
  app.post(`${base}/staff/coupons/:couponId/redeem`, { schema: { params: paramsSchema({ couponId: text(128) }), body: purchaseBody } }, async (request) => {
    const actor = await staff(request);
    return db.redeemCoupon(params(request).storeId, params(request).couponId!, (request.body as { purchaseAmountYen: number }).purchaseAmountYen, mutation(request, actor));
  });
  app.post(`${base}/staff/coupons/:couponId/redeem-birthday`, {
    schema: { params: paramsSchema({ couponId: text(128) }), body: object({ eligiblePurchaseConfirmed: { type: 'boolean', const: true } }) },
  }, async (request) => {
    const actor = await staff(request);
    const operation = mutation(request, actor);
    if (!db.redeemBirthdayCoupon) throw new DomainError('UPDATE_REQUIRED', 503, 'お誕生月特典の更新設定が未完了です。');
    return db.redeemBirthdayCoupon(params(request).storeId, params(request).couponId!, (request.body as { eligiblePurchaseConfirmed: boolean }).eligiblePurchaseConfirmed, operation);
  });
  app.post(`${base}/staff/coupons/:couponId/redeem-signup`, {
    schema: { params: paramsSchema({ couponId: text(128) }), body: object({ eligiblePurchaseConfirmed: { type: 'boolean', const: true } }) },
  }, async request => {
    const actor = await staff(request), operation = mutation(request, actor);
    if (!db.redeemSignupCoupon) throw new DomainError('UPDATE_REQUIRED', 503, '会員登録特典の更新設定が未完了です。');
    return db.redeemSignupCoupon(params(request).storeId, params(request).couponId!, (request.body as { eligiblePurchaseConfirmed: boolean }).eligiblePurchaseConfirmed, operation);
  });
  app.get(`${base}/staff/stats`, { schema: { params: paramsSchema() } }, async (request) => db.stats(params(request).storeId, await staff(request)));
  app.post(`${base}/staff/notices`, { schema: { params: paramsSchema(), body: noticeBody } }, async (request) => {
    const actor = await staff(request);
    const input = request.body as { title: string; body: string; notify?: boolean; expectedVersion?: number };
    if (input.notify === true) {
      const pushReady = options.commerce?.pushEnabled || (options.commerce?.webPush?.enabled && await options.commerce.db.webPushSchemaReady?.());
      if (!pushReady || !options.commerce?.db.saveNoticeAndNotify || !await options.commerce.db.noticePushSchemaReady?.()) throw new DomainError('NOTICE_PUSH_NOT_READY', 503, 'お店のお知らせ通知は準備中です。');
      const result = await options.commerce.db.saveNoticeAndNotify(params(request).storeId, input, mutation(request, actor));
      try { void Promise.resolve(options.commerce.onQueued?.()).catch(() => app.log.warn({ event: 'push_wakeup_failed' }, '通知は送信待ちとして保持されています。')); }
      catch { app.log.warn({ event: 'push_wakeup_failed' }, '通知は送信待ちとして保持されています。'); }
      return result;
    }
    return db.saveNotice(params(request).storeId, input, mutation(request, actor));
  });
  app.put(`${base}/staff/notices/:id`, { schema: { params: paramsSchema({ id: text(128) }), body: noticeBody } }, async (request) => {
    const actor = await staff(request);
    const input = { ...request.body as { title: string; body: string; notify?: boolean; expectedVersion?: number }, id: params(request).id! };
    if (input.notify === true) {
      if (!options.commerce?.pushEnabled || !options.commerce.db.saveNoticeAndNotify || !await options.commerce.db.noticePushSchemaReady?.()) throw new DomainError('NOTICE_PUSH_NOT_READY', 503, 'お店のお知らせ通知は準備中です。');
      const result = await options.commerce.db.saveNoticeAndNotify(params(request).storeId, input, mutation(request, actor));
      try { void Promise.resolve(options.commerce.onQueued?.()).catch(() => app.log.warn({ event: 'push_wakeup_failed' }, '通知は送信待ちとして保持されています。')); }
      catch { app.log.warn({ event: 'push_wakeup_failed' }, '通知は送信待ちとして保持されています。'); }
      return result;
    }
    return db.saveNotice(params(request).storeId, input, mutation(request, actor));
  });
  app.delete(`${base}/staff/notices/:id`, { schema: { params: paramsSchema({ id: text(128) }) } }, async (request) => {
    const actor = await staff(request);
    return db.deleteNotice(params(request).storeId, params(request).id!, mutation(request, actor));
  });
  app.get(`${base}/owner/staff`, { schema: { params: paramsSchema() } }, async (request) => db.listStaff(params(request).storeId, await staff(request, true)));
  app.put(`${base}/owner/staff/:uid`, {
    schema: { params: paramsSchema({ uid: text(128) }), body: object({ role: { type: 'string', enum: ['owner', 'staff'] }, active: { type: 'boolean' } }) },
  }, async (request) => {
    const actor = await staff(request, true);
    const body = request.body as { role: StaffRole; active: boolean };
    if (body.active) await verifier.verifyStaffUid(params(request).uid!);
    return db.setStaff(params(request).storeId, params(request).uid!, body.role, body.active, mutation(request, actor));
  });
  app.get(`${base}/owner/audit`, { schema: { params: paramsSchema() } }, async (request) => db.audit(params(request).storeId, await staff(request, true)));
  await registerCommerceRoutes(app, { runtime: options.commerce, storeId: options.storeId, configuredStore, identity, staff, mutation });
  return app;
}
