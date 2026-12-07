import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type {
  CheckoutSession, DecidePickupReservation, PaymentMethod, PickupOffer, PickupReservation,
  RegisterPushDevice, RequestPickupReservation, SavePickupOffer, TimeSaleInput, TimeSaleResult,
} from '../../../shared/commerce.js';
import { DomainError } from '../types.js';
import type { ProductionIdentity, ProductionMutation } from './types.js';
import { assertVerifiedPaymentEvent, type VerifiedPaymentEvent } from './paymentGateway.js';
import { isExpoPushToken, type PushDeliveryJob, type PushDeliveryStore } from './pushDispatcher.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (code: string, status: number, message: string): never => { throw new DomainError(code, status, message); };
const iso = (value: Date | string) => new Date(value).toISOString();
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
type Store = { id: string; firebase_project_id: string };
type Member = { id: string; nickname: string; number: string };
type Context = { client: PoolClient; store: Store; now: Date; member: Member | null };
type OfferRow = { id: string; name: string; description: string; price_yen: number; published: boolean; version: number; updated_at: Date };
type ReservationRow = {
  id: string; store_id: string; member_id: string | null; offer_id: string; product_name: string; unit_price_yen: number;
  quantity: number; total_amount_yen: number; desired_pickup_at: Date; note: string;
  status: PickupReservation['status']; version: number; payment_expires_at: Date | null; paid_at: Date | null;
  created_at: Date; updated_at: Date; nickname?: string | null; number?: string | null;
};
type AttemptRow = {
  id: string; store_id: string; reservation_id: string; provider: string; method: PaymentMethod; idempotency_key: string;
  lease_id: string; lease_until: Date; session_id: string | null; session_url: string | null; expires_at: Date; result_unknown: boolean;
};
export type PreparedCheckout = { existing: CheckoutSession } | {
  attemptId: string; leaseId: string; reservationId: string; amountYen: number; expiresAt: string; idempotencyKey: string;
};

/** Physical-goods operations only. Card details are never stored by this API. */
export class PostgresCommerceDatabase implements PushDeliveryStore {
  constructor(readonly pool: Pool, private readonly options: { now?: () => Date; storeId?: string } = {}) {}

  async schemaReady(): Promise<boolean> {
    const result = await this.pool.query<{ ready: boolean }>("SELECT "
      + "to_regclass('tamaya.pickup_offers') IS NOT NULL AND to_regclass('tamaya.pickup_reservations') IS NOT NULL "
      + "AND to_regclass('tamaya.pickup_checkouts') IS NOT NULL AND to_regclass('tamaya.pickup_payment_events') IS NOT NULL "
      + "AND to_regclass('tamaya.push_devices') IS NOT NULL AND to_regclass('tamaya.push_deliveries') IS NOT NULL "
      + "AND EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='pickup_checkouts' AND column_name='result_unknown' AND is_nullable='NO') AS ready");
    return result.rows[0]?.ready === true;
  }
  private async tx<T>(work: (client: PoolClient, now: Date) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const now = this.options.now?.() ?? (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0].now;
      const result = await work(client, now);
      await client.query('COMMIT'); return result;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }
  private async authorize(client: PoolClient, storeId: string, actor: ProductionIdentity, staff = false, lockMember = false) {
    const store = (await client.query<Store>('SELECT id,firebase_project_id FROM tamaya.stores WHERE id=$1 FOR SHARE', [storeId])).rows[0];
    if (!store) fail('STORE_NOT_FOUND', 404, '店舗が見つかりません。');
    if (!actor?.uid || actor.uid.length > 128 || actor.projectId !== store.firebase_project_id) fail('UNAUTHENTICATED', 401, 'ログインを確認できません。');
    if (!actor.emailVerified) fail('EMAIL_NOT_VERIFIED', 403, '確認メールの手続きを完了してください。');
    if ((await client.query("SELECT 1 FROM tamaya.deletion_jobs WHERE firebase_project_id=$1 AND uid=$2 AND state='pending'", [actor.projectId, actor.uid])).rowCount) fail('ACCOUNT_DELETING', 410, '退会処理中のアカウントです。');
    const member = (await client.query<Member>("SELECT id,nickname,number FROM tamaya.members WHERE store_id=$1 AND uid=$2 AND state='active'" + (lockMember ? ' FOR UPDATE' : ' FOR SHARE'), [storeId, actor.uid])).rows[0] ?? null;
    if (staff) {
      if (!(await client.query('SELECT 1 FROM tamaya.staff WHERE store_id=$1 AND uid=$2 AND active FOR SHARE', [storeId, actor.uid])).rowCount) fail('FORBIDDEN', 403, '店舗スタッフの権限が必要です。');
    } else if (!member) fail('MEMBER_NOT_FOUND', 404, '先に会員登録を完了してください。');
    return { store, member };
  }
  private async mutate<T>(storeId: string, mutation: ProductionMutation, staff: boolean,
    work: (context: Context) => Promise<{ result: T; memberId?: string | null }>): Promise<T> {
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(mutation.idempotencyKey) || !mutation.fingerprint || mutation.fingerprint.length > 256) fail('IDEMPOTENCY_KEY_REQUIRED', 400, '操作を識別できません。');
    return this.tx(async (client, now) => {
      const auth = await this.authorize(client, storeId, mutation.actor, staff, !staff);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [storeId + ':' + mutation.actor.uid + ':' + mutation.idempotencyKey]);
      const old = (await client.query<{ fingerprint: string; response: T }>('SELECT fingerprint,response FROM tamaya.idempotency WHERE store_id=$1 AND actor_uid=$2 AND key=$3', [storeId, mutation.actor.uid, mutation.idempotencyKey])).rows[0];
      if (old) {
        if (old.fingerprint !== mutation.fingerprint) fail('IDEMPOTENCY_CONFLICT', 409, '前の操作と内容が異なります。画面を更新してください。');
        return old.response;
      }
      const { result, memberId } = await work({ client, now, ...auth });
      await client.query('INSERT INTO tamaya.idempotency(store_id,actor_uid,key,fingerprint,member_id,response,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [storeId, mutation.actor.uid, mutation.idempotencyKey, mutation.fingerprint, memberId ?? auth.member?.id ?? null, JSON.stringify(result), now]);
      return result;
    });
  }
  private offer(row: OfferRow): PickupOffer {
    return { id: row.id, name: row.name, description: row.description, priceYen: row.price_yen, published: row.published, version: row.version, updatedAt: iso(row.updated_at) };
  }
  private reservation(row: ReservationRow, now: Date, exposeCustomer = false): PickupReservation {
    const status = row.status === 'awaiting_payment' && row.payment_expires_at && row.payment_expires_at <= now ? 'expired'
      : row.status === 'requested' && row.desired_pickup_at <= now ? 'expired' : row.status;
    return { id: row.id, offerId: row.offer_id, productName: row.product_name, unitPriceYen: row.unit_price_yen,
      quantity: row.quantity, totalAmountYen: row.total_amount_yen, desiredPickupAt: iso(row.desired_pickup_at), note: row.note,
      status, version: row.version, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
      paymentExpiresAt: row.payment_expires_at ? iso(row.payment_expires_at) : null, paidAt: row.paid_at ? iso(row.paid_at) : null,
      customer: exposeCustomer && row.nickname && row.number ? { nickname: row.nickname, number: row.number } : null };
  }
  private async reservationRow(client: PoolClient, storeId: string, id: string, lock = false): Promise<ReservationRow> {
    if (!uuid.test(id)) fail('RESERVATION_NOT_FOUND', 404, '取り置きが見つかりません。');
    const row = (await client.query<ReservationRow>('SELECT r.*,m.nickname,m.number FROM tamaya.pickup_reservations r '
      + 'LEFT JOIN tamaya.members m ON m.store_id=r.store_id AND m.id=r.member_id WHERE r.store_id=$1 AND r.id=$2'
      + (lock ? ' FOR UPDATE OF r' : ''), [storeId, id])).rows[0];
    if (!row) fail('RESERVATION_NOT_FOUND', 404, '取り置きが見つかりません。'); return row;
  }
  private async enqueue(client: PoolClient, storeId: string, eventKey: string, audience: 'member' | 'staff', category: 'booking' | 'marketing',
    now: Date, title: string, body: string, data: Record<string, string>, memberId?: string | null): Promise<number> {
    const result = await client.query<{ recipient_uid: string }>(
      'INSERT INTO tamaya.push_deliveries (id,store_id,device_id,recipient_uid,event_key,category,audience,title,body,data,next_attempt_at,created_at,updated_at) '
      + 'SELECT gen_random_uuid(),d.store_id,d.id,d.uid,$2,$3,$4,$5,$6,$7,$8,$8,$8 FROM tamaya.push_devices d JOIN tamaya.stores s ON s.id=d.store_id '
      + "WHERE d.store_id=$1 AND d.active AND CASE WHEN $3='marketing' THEN d.marketing ELSE d.booking_updates END "
      + "AND NOT EXISTS(SELECT 1 FROM tamaya.deletion_jobs j WHERE j.firebase_project_id=s.firebase_project_id AND j.uid=d.uid AND j.state='pending') "
      + "AND CASE WHEN $4='staff' THEN EXISTS(SELECT 1 FROM tamaya.staff st WHERE st.store_id=d.store_id AND st.uid=d.uid AND st.active) "
      + "ELSE EXISTS(SELECT 1 FROM tamaya.members m WHERE m.store_id=d.store_id AND m.uid=d.uid AND m.state='active' AND ($9::uuid IS NULL OR m.id=$9)) END "
      + 'ON CONFLICT(store_id,event_key,device_id) DO NOTHING RETURNING recipient_uid',
      [storeId, eventKey, category, audience, title, body, JSON.stringify(data), now, memberId ?? null]);
    return new Set(result.rows.map(row => row.recipient_uid)).size;
  }
  private async reservationNotice(client: PoolClient, storeId: string, row: ReservationRow, now: Date, staff = true, customer = true): Promise<void> {
    const eventId = 'reservation:' + row.id + ':' + row.status + ':' + row.version;
    const data = { type: 'reservation', storeId, eventId, reservationId: row.id };
    if (staff) await this.enqueue(client, storeId, eventId + ':staff', 'staff', 'booking', now, 'むさしの玉屋',
      row.status === 'requested' ? '新しい取り置きのお申し込みがあります。アプリでご確認ください。' : '取り置きに更新があります。アプリでご確認ください。', data);
    if (customer && row.member_id) await this.enqueue(client, storeId, eventId + ':member', 'member', 'booking', now, 'むさしの玉屋',
      'お取り置きに更新があります。アプリでご確認ください。', data, row.member_id);
  }
  async listOffers(storeId: string, actor?: ProductionIdentity, staffView = false): Promise<PickupOffer[]> {
    if (staffView) return this.tx(async (client) => {
      await this.authorize(client, storeId, actor!, true);
      return (await client.query<OfferRow>('SELECT * FROM tamaya.pickup_offers WHERE store_id=$1 ORDER BY updated_at DESC,id LIMIT 100', [storeId])).rows.map(row => this.offer(row));
    });
    return (await this.pool.query<OfferRow>('SELECT * FROM tamaya.pickup_offers WHERE store_id=$1 AND published ORDER BY updated_at DESC,id LIMIT 100', [storeId])).rows.map(row => this.offer(row));
  }
  async saveOffer(storeId: string, input: SavePickupOffer, mutation: ProductionMutation): Promise<PickupOffer> {
    if (!input || typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 80 || typeof input.description !== 'string' || input.description.length > 1000
      || !Number.isSafeInteger(input.priceYen) || input.priceYen < 1 || input.priceYen > 100_000_000 || typeof input.published !== 'boolean') fail('INVALID_REQUEST', 400, '商品名、税込価格、説明を確認してください。');
    return this.mutate(storeId, mutation, true, async ({ client, now }) => {
      let row: OfferRow;
      if (input.id) {
        if (!uuid.test(input.id) || !Number.isSafeInteger(input.expectedVersion)) fail('INVALID_REQUEST', 400, '商品の版を確認してください。');
        const result = await client.query<OfferRow>('UPDATE tamaya.pickup_offers SET name=$3,description=$4,price_yen=$5,published=$6,updated_at=$7,version=version+1 WHERE store_id=$1 AND id=$2 AND version=$8 RETURNING *',
          [storeId, input.id, input.name.trim(), input.description.trim(), input.priceYen, input.published, now, input.expectedVersion]);
        if (!result.rows[0]) fail('OFFER_CHANGED', 409, '商品情報が更新されています。読み込み直してください。'); row = result.rows[0];
      } else row = (await client.query<OfferRow>('INSERT INTO tamaya.pickup_offers(id,store_id,name,description,price_yen,published,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$7) RETURNING *',
        [randomUUID(), storeId, input.name.trim(), input.description.trim(), input.priceYen, input.published, now])).rows[0];
      return { result: this.offer(row) };
    });
  }
  async requestReservation(storeId: string, input: RequestPickupReservation, mutation: ProductionMutation): Promise<PickupReservation> {
    if (!input || !uuid.test(input.offerId) || !Number.isSafeInteger(input.expectedOfferVersion)
      || !Number.isSafeInteger(input.quantity) || input.quantity < 1 || input.quantity > 99 || typeof input.note !== 'string' || input.note.length > 500
      || typeof input.desiredPickupAt !== 'string' || !Number.isFinite(new Date(input.desiredPickupAt).getTime())) fail('INVALID_REQUEST', 400, '商品、数量、受取日時を確認してください。');
    return this.mutate(storeId, mutation, false, async ({ client, now, member }) => {
      const pickup = new Date(input.desiredPickupAt);
      if (pickup <= now || pickup.getTime() > now.getTime() + 30 * 86400_000) fail('INVALID_PICKUP_TIME', 400, '受取日時は今から30日以内を指定してください。');
      const offer = (await client.query<OfferRow>('SELECT * FROM tamaya.pickup_offers WHERE store_id=$1 AND id=$2 AND published FOR SHARE', [storeId, input.offerId])).rows[0];
      if (!offer) fail('OFFER_NOT_AVAILABLE', 404, '現在この商品はお申し込みできません。');
      if (offer.version !== input.expectedOfferVersion) fail('OFFER_CHANGED', 409, '価格や商品情報が変わりました。最新の表示を確認してください。');
      const total = offer.price_yen * input.quantity;
      if (!Number.isSafeInteger(total) || total > 100_000_000) fail('INVALID_REQUEST', 400, '数量を確認してください。');
      const count = (await client.query<{ count: string }>("SELECT count(*) AS count FROM tamaya.pickup_reservations WHERE store_id=$1 AND member_id=$2 AND status IN ('requested','awaiting_payment') AND desired_pickup_at>$3", [storeId, member!.id, now])).rows[0];
      if (Number(count.count) >= 10) fail('TOO_MANY_RESERVATIONS', 409, '受付中のお取り置きが多いため、店舗へお問い合わせください。');
      const row = (await client.query<ReservationRow>(
        'INSERT INTO tamaya.pickup_reservations (id,store_id,member_id,offer_id,product_name,unit_price_yen,quantity,total_amount_yen,desired_pickup_at,note,status,created_at,updated_at) '
        + "VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'requested',$11,$11) RETURNING *",
        [randomUUID(), storeId, member!.id, offer.id, offer.name, offer.price_yen, input.quantity, total, pickup, input.note.trim(), now])).rows[0];
      row.nickname = member!.nickname; row.number = member!.number;
      await this.reservationNotice(client, storeId, row, now, true, false);
      return { result: this.reservation(row, now), memberId: member!.id };
    });
  }
  async listReservations(storeId: string, actor: ProductionIdentity, staffView = false): Promise<PickupReservation[]> {
    return this.tx(async (client, now) => {
      const { member } = await this.authorize(client, storeId, actor, staffView);
      const rows = (await client.query<ReservationRow>('SELECT r.*,m.nickname,m.number FROM tamaya.pickup_reservations r '
        + 'LEFT JOIN tamaya.members m ON m.store_id=r.store_id AND m.id=r.member_id WHERE r.store_id=$1 '
        + (staffView ? '' : 'AND r.member_id=$2 ') + 'ORDER BY r.created_at DESC,r.id LIMIT 100', staffView ? [storeId] : [storeId, member!.id])).rows;
      return rows.map(row => this.reservation(row, now, staffView));
    });
  }
  async decideReservation(storeId: string, id: string, input: DecidePickupReservation, mutation: ProductionMutation): Promise<PickupReservation> {
    if (!input || !['approve', 'reject'].includes(input.decision) || !Number.isSafeInteger(input.expectedVersion)) fail('INVALID_REQUEST', 400, '取り置きの状態を確認してください。');
    return this.mutate(storeId, mutation, true, async ({ client, now }) => {
      const row = await this.reservationRow(client, storeId, id, true);
      if (row.version !== input.expectedVersion || row.status !== 'requested' || row.desired_pickup_at <= now || !row.member_id) fail('RESERVATION_CHANGED', 409, '取り置きの状態が変わりました。更新してご確認ください。');
      if (!(await client.query("SELECT 1 FROM tamaya.members m JOIN tamaya.stores s ON s.id=m.store_id WHERE m.store_id=$1 AND m.id=$2 AND m.state='active' AND NOT EXISTS(SELECT 1 FROM tamaya.deletion_jobs j WHERE j.firebase_project_id=s.firebase_project_id AND j.uid=m.uid AND j.state='pending')", [storeId, row.member_id])).rowCount) fail('RESERVATION_CHANGED', 409, 'この会員の取り置きは受付できません。');
      const expires = input.decision === 'approve' ? new Date(Math.min(now.getTime() + 30 * 60_000, row.desired_pickup_at.getTime())) : null;
      const result = (await client.query<ReservationRow>('UPDATE tamaya.pickup_reservations SET status=$3,payment_expires_at=$4,version=version+1,updated_at=$5 WHERE store_id=$1 AND id=$2 RETURNING *',
        [storeId, id, input.decision === 'approve' ? 'awaiting_payment' : 'rejected', expires, now])).rows[0];
      result.nickname = row.nickname; result.number = row.number;
      await this.reservationNotice(client, storeId, result, now, false, true);
      return { result: this.reservation(result, now, true), memberId: row.member_id };
    });
  }
  async collectReservation(storeId: string, id: string, expectedVersion: number, mutation: ProductionMutation): Promise<PickupReservation> {
    return this.mutate(storeId, mutation, true, async ({ client, now }) => {
      const row = await this.reservationRow(client, storeId, id, true);
      if (!Number.isSafeInteger(expectedVersion) || row.version !== expectedVersion || row.status !== 'paid') fail('RESERVATION_CHANGED', 409, '決済済みの取り置きだけお渡し済みにできます。');
      const result = (await client.query<ReservationRow>("UPDATE tamaya.pickup_reservations SET status='collected',collected_at=$3,version=version+1,updated_at=$3 WHERE store_id=$1 AND id=$2 RETURNING *", [storeId, id, now])).rows[0];
      result.nickname = row.nickname; result.number = row.number;
      return { result: this.reservation(result, now, true), memberId: row.member_id };
    });
  }

  async prepareCheckout(storeId: string, id: string, method: PaymentMethod, mutation: ProductionMutation, provider: string): Promise<PreparedCheckout> {
    if (!['card', 'paypay'].includes(method) || !/^[a-z][a-z0-9_-]{0,31}$/.test(provider)) fail('INVALID_PAYMENT_REQUEST', 400, '支払い方法を確認してください。');
    return this.tx(async (client, now) => {
      const { member } = await this.authorize(client, storeId, mutation.actor);
      const row = await this.reservationRow(client, storeId, id, true);
      if (row.member_id !== member!.id) fail('RESERVATION_NOT_FOUND', 404, '取り置きが見つかりません。');
      if (row.status !== 'awaiting_payment' || !row.payment_expires_at || row.payment_expires_at <= now) fail('RESERVATION_NOT_PAYABLE', 409, '現在この取り置きはお支払いできません。');
      const old = (await client.query<AttemptRow>('SELECT * FROM tamaya.pickup_checkouts WHERE store_id=$1 AND reservation_id=$2 FOR UPDATE', [storeId, id])).rows[0];
      if (old) {
        if (old.provider !== provider || old.method !== method) fail('CHECKOUT_ALREADY_STARTED', 409, '先に選んだ支払い方法で決済を開始しています。');
        if (old.session_id && old.session_url && old.expires_at > now) return { existing: { id: old.session_id, url: old.session_url, expiresAt: iso(old.expires_at) } };
        if (old.result_unknown || old.lease_until <= now) fail('PAYMENT_RESULT_UNKNOWN', 503, '決済画面の作成結果を確認中です。重複作成せず、店舗へお問い合わせください。');
        fail('CHECKOUT_PROCESSING', 409, '決済画面を準備しています。少し待ってから確認してください。');
      }
      const attemptId = randomUUID(), leaseId = randomUUID();
      await client.query('INSERT INTO tamaya.pickup_checkouts(id,store_id,reservation_id,provider,method,idempotency_key,lease_id,lease_until,expires_at,created_at,updated_at) '
        + 'VALUES($1,$2,$3,$4,$5,$10,$6,$7,$8,$9,$9)', [attemptId, storeId, id, provider, method, leaseId, new Date(now.getTime() + 60_000), row.payment_expires_at, now, attemptId]);
      return { attemptId, leaseId, reservationId: row.id, amountYen: row.total_amount_yen, expiresAt: iso(row.payment_expires_at!), idempotencyKey: attemptId };
    });
  }
  async attachCheckout(storeId: string, attemptId: string, leaseId: string, session: CheckoutSession, provider: string): Promise<CheckoutSession> {
    if (!session || typeof session.id !== 'string' || session.id.length > 200 || !session.id || !Number.isFinite(new Date(session.expiresAt).getTime())) fail('INVALID_PAYMENT_RESPONSE', 502, '決済画面を確認できませんでした。');
    let url: URL;
    try { url = new URL(session.url); } catch { return fail('INVALID_PAYMENT_RESPONSE', 502, '決済画面を確認できませんでした。'); }
    if (url.protocol !== 'https:' || url.username || url.password || session.url.length > 2048) fail('INVALID_PAYMENT_RESPONSE', 502, '決済画面を確認できませんでした。');
    return this.tx(async (client, now) => {
      const lookup = (await client.query<AttemptRow>('SELECT * FROM tamaya.pickup_checkouts WHERE store_id=$1 AND id=$2', [storeId, attemptId])).rows[0];
      if (!lookup) fail('PAYMENT_RESULT_UNKNOWN', 409, '決済画面の状態を確認できません。');
      const row = await this.reservationRow(client, storeId, lookup.reservation_id, true);
      const attempt = (await client.query<AttemptRow>('SELECT * FROM tamaya.pickup_checkouts WHERE store_id=$1 AND id=$2 FOR UPDATE', [storeId, attemptId])).rows[0];
      if (attempt.lease_id !== leaseId || attempt.provider !== provider || attempt.result_unknown) fail('PAYMENT_RESULT_UNKNOWN', 409, '決済画面の状態を確認できません。');
      if (row.status !== 'awaiting_payment' || !row.payment_expires_at || row.payment_expires_at <= now || new Date(session.expiresAt) > row.payment_expires_at || new Date(session.expiresAt) <= now) fail('RESERVATION_NOT_PAYABLE', 409, 'お支払いの受付期限を過ぎています。');
      await client.query('UPDATE tamaya.pickup_checkouts SET session_id=$3,session_url=$4,expires_at=$5,updated_at=$6 WHERE store_id=$1 AND id=$2', [storeId, attemptId, session.id, session.url, session.expiresAt, now]);
      return { id: session.id, url: session.url, expiresAt: session.expiresAt };
    });
  }
  async markCheckoutUnknown(storeId: string, attemptId: string, leaseId: string): Promise<void> {
    await this.pool.query('UPDATE tamaya.pickup_checkouts SET result_unknown=true,updated_at=clock_timestamp() WHERE store_id=$1 AND id=$2 AND lease_id=$3 AND session_id IS NULL', [storeId, attemptId, leaseId]);
  }
  async applyPaymentEvent(event: VerifiedPaymentEvent): Promise<{ processed: true }> {
    assertVerifiedPaymentEvent(event);
    return this.tx(async (client, now) => {
      const fingerprint = hash(JSON.stringify([event.storeId, event.reservationId, event.sessionId, event.status, event.amountYen, event.currency, event.occurredAt, event.attemptId ?? null, event.method ?? null]));
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['payment-event:' + event.provider + ':' + event.eventId]);
      const old = (await client.query<{ fingerprint: string }>('SELECT fingerprint FROM tamaya.pickup_payment_events WHERE provider=$1 AND event_id=$2', [event.provider, event.eventId])).rows[0];
      if (old) {
        if (old.fingerprint !== fingerprint) fail('PAYMENT_EVENT_CONFLICT', 409, '決済通知の内容が一致しません。');
        return { processed: true };
      }
      const row = await this.reservationRow(client, event.storeId, event.reservationId, true);
      const attempt = (await client.query<AttemptRow>('SELECT * FROM tamaya.pickup_checkouts WHERE store_id=$1 AND reservation_id=$2 FOR UPDATE', [event.storeId, event.reservationId])).rows[0];
      if (!attempt || attempt.provider !== event.provider || event.amountYen !== row.total_amount_yen || event.currency !== 'JPY'
        || (event.method && event.method !== attempt.method)
        || (attempt.session_id ? attempt.session_id !== event.sessionId : event.attemptId !== attempt.id)) fail('PAYMENT_MISMATCH', 400, '決済通知が取り置きと一致しません。');
      if (new Date(event.occurredAt).getTime() > now.getTime() + 300_000) fail('PAYMENT_MISMATCH', 400, '決済通知の日時を確認できません。');
      await client.query('INSERT INTO tamaya.pickup_payment_events(provider,event_id,store_id,reservation_id,session_id,fingerprint,status,amount_yen,occurred_at,processed_at) '
        + 'VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)', [event.provider, event.eventId, event.storeId, event.reservationId, event.sessionId, fingerprint, event.status, event.amountYen, event.occurredAt, now]);
      if (!attempt.session_id) await client.query('UPDATE tamaya.pickup_checkouts SET session_id=$3,result_unknown=false,updated_at=$4 WHERE store_id=$1 AND id=$2', [event.storeId, attempt.id, event.sessionId, now]);
      let next = row.status;
      if (event.status === 'paid' && !['paid', 'collected', 'refunded', 'refund_required'].includes(row.status)) {
        const active = row.member_id && (await client.query("SELECT 1 FROM tamaya.members m JOIN tamaya.stores s ON s.id=m.store_id WHERE m.store_id=$1 AND m.id=$2 AND m.state='active' "
          + "AND NOT EXISTS(SELECT 1 FROM tamaya.deletion_jobs j WHERE j.firebase_project_id=s.firebase_project_id AND j.uid=m.uid AND j.state='pending')", [event.storeId, row.member_id])).rowCount;
        next = ['awaiting_payment', 'expired'].includes(row.status) && row.payment_expires_at && new Date(event.occurredAt) <= row.payment_expires_at && active ? 'paid' : 'refund_required';
      } else if (event.status === 'refunded') next = 'refunded';
      else if (event.status === 'expired' && row.status === 'awaiting_payment') next = 'expired';
      if (next !== row.status) {
        const updated = (await client.query<ReservationRow>("UPDATE tamaya.pickup_reservations SET status=$3,paid_at=CASE WHEN $4 THEN COALESCE(paid_at,$5) ELSE paid_at END,version=version+1,updated_at=$6 WHERE store_id=$1 AND id=$2 RETURNING *",
          [event.storeId, row.id, next, event.status === 'paid', event.occurredAt, now])).rows[0];
        await this.reservationNotice(client, event.storeId, updated, now);
      }
      return { processed: true };
    });
  }

  async registerPushDevice(storeId: string, input: RegisterPushDevice, mutation: ProductionMutation): Promise<{ registered: true }> {
    if (!input || !uuid.test(input.installationId) || !isExpoPushToken(input.token) || !['ios', 'android'].includes(input.platform)
      || typeof input.bookingUpdates !== 'boolean' || typeof input.marketing !== 'boolean') fail('INVALID_REQUEST', 400, '通知設定を確認してください。');
    return this.tx(async (client, now) => {
      const staff = (await client.query('SELECT 1 FROM tamaya.staff WHERE store_id=$1 AND uid=$2 AND active', [storeId, mutation.actor.uid])).rowCount;
      await this.authorize(client, storeId, mutation.actor, Boolean(staff));
      for (const key of ['push-install:' + storeId + ':' + input.installationId, 'push-token:' + hash(input.token)].sort()) {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [key]);
      }
      await client.query('DELETE FROM tamaya.push_devices WHERE store_id=$1 AND installation_id=$2 AND token<>$3', [storeId, input.installationId, input.token]);
      await client.query('INSERT INTO tamaya.push_devices(id,store_id,installation_id,uid,token,platform,booking_updates,marketing,active,created_at,updated_at) '
        + 'VALUES($1,$2,$3,$4,$5,$6,$7,$8,true,$9,$9) ON CONFLICT(token) DO UPDATE SET '
        + 'store_id=EXCLUDED.store_id,installation_id=EXCLUDED.installation_id,uid=EXCLUDED.uid,platform=EXCLUDED.platform,'
        + 'booking_updates=EXCLUDED.booking_updates,marketing=EXCLUDED.marketing,active=true,updated_at=EXCLUDED.updated_at',
        [randomUUID(), storeId, input.installationId, mutation.actor.uid, input.token, input.platform, input.bookingUpdates, input.marketing, now]);
      return { registered: true };
    });
  }
  async unregisterPushDevice(storeId: string, installationId: string, mutation: ProductionMutation): Promise<{ removed: true }> {
    if (!uuid.test(installationId)) fail('INVALID_REQUEST', 400, '通知設定を確認してください。');
    return this.tx(async (client) => {
      const staff = (await client.query('SELECT 1 FROM tamaya.staff WHERE store_id=$1 AND uid=$2 AND active', [storeId, mutation.actor.uid])).rowCount;
      await this.authorize(client, storeId, mutation.actor, Boolean(staff));
      await client.query('DELETE FROM tamaya.push_devices WHERE store_id=$1 AND installation_id=$2 AND uid=$3', [storeId, installationId, mutation.actor.uid]);
      return { removed: true };
    });
  }
  async announceTimeSale(storeId: string, input: TimeSaleInput, mutation: ProductionMutation): Promise<TimeSaleResult> {
    if (!input || typeof input.title !== 'string' || !input.title.trim() || input.title.trim().length > 80 || typeof input.body !== 'string' || !input.body.trim() || input.body.trim().length > 1000) fail('INVALID_REQUEST', 400, 'タイムセールの見出しと本文を入力してください。');
    return this.mutate(storeId, mutation, true, async ({ client, now }) => {
      const id = randomUUID();
      await client.query('INSERT INTO tamaya.notices(id,store_id,title,body,updated_at) VALUES($1,$2,$3,$4,$5)', [id, storeId, input.title.trim(), input.body.trim(), now]);
      const recipients = await this.enqueue(client, storeId, 'time-sale:' + id, 'member', 'marketing', now, input.title.trim(), input.body.trim(), { type: 'time_sale', storeId, eventId: id });
      return { result: { id, queued: recipients > 0, recipients } };
    });
  }
  async expireUnpaidReservations(): Promise<number> {
    if (!await this.schemaReady()) return 0;
    return this.tx(async (client, now) => {
      const rows = (await client.query<ReservationRow>("UPDATE tamaya.pickup_reservations SET status='expired',version=version+1,updated_at=$1 "
        + "WHERE ($2::text IS NULL OR store_id=$2) AND ((status='requested' AND desired_pickup_at<=$1) OR (status='awaiting_payment' AND payment_expires_at<=$1)) RETURNING *", [now, this.options.storeId ?? null])).rows;
      for (const row of rows) await this.reservationNotice(client, row.store_id, row, now);
      return rows.length;
    });
  }

  async claimPushJobs(limit: number, leaseSeconds: number): Promise<PushDeliveryJob[]> {
    if (!await this.schemaReady()) return [];
    const count = Number.isFinite(limit) ? Math.max(1, Math.min(100, Math.floor(limit))) : 100;
    const leaseMs = (Number.isFinite(leaseSeconds) ? Math.max(5, Math.min(300, Math.floor(leaseSeconds))) : 30) * 1000;
    return this.tx(async (client, now) => {
      const rows = (await client.query<{
        id: string; token: string; title: string; body: string; data: Record<string, string>; attempts: number; ticket_id: string | null; eligible: boolean;
      }>('SELECT q.id,d.token,q.title,q.body,q.data,q.attempts,q.ticket_id,'
        + "(d.active AND d.uid=q.recipient_uid AND d.store_id=q.store_id AND CASE WHEN q.category='marketing' THEN d.marketing ELSE d.booking_updates END "
        + "AND NOT EXISTS(SELECT 1 FROM tamaya.deletion_jobs j WHERE j.firebase_project_id=s.firebase_project_id AND j.uid=q.recipient_uid AND j.state='pending') "
        + "AND CASE WHEN q.audience='staff' THEN EXISTS(SELECT 1 FROM tamaya.staff st WHERE st.store_id=q.store_id AND st.uid=q.recipient_uid AND st.active) "
        + "ELSE EXISTS(SELECT 1 FROM tamaya.members m WHERE m.store_id=q.store_id AND m.uid=q.recipient_uid AND m.state='active') END) AS eligible "
        + 'FROM tamaya.push_deliveries q JOIN tamaya.push_devices d ON d.id=q.device_id JOIN tamaya.stores s ON s.id=q.store_id '
        + "WHERE q.state IN ('pending','leased','accepted') AND q.next_attempt_at<=$1 AND (q.lease_until IS NULL OR q.lease_until<=$1) "
        + 'AND ($3::text IS NULL OR q.store_id=$3) ORDER BY q.next_attempt_at,q.id LIMIT $2 FOR UPDATE OF q SKIP LOCKED',
        [now, count, this.options.storeId ?? null])).rows;
      const jobs: PushDeliveryJob[] = [];
      for (const row of rows) {
        if (!row.eligible) {
          await client.query("UPDATE tamaya.push_deliveries SET state='failed',error_code='recipient_inactive',lease_id=NULL,lease_until=NULL,updated_at=$2 WHERE id=$1", [row.id, now]);
          continue;
        }
        const leaseId = randomUUID();
        await client.query("UPDATE tamaya.push_deliveries SET state='leased',lease_id=$2,lease_until=$3,attempts=attempts+1,updated_at=$4 WHERE id=$1", [row.id, leaseId, new Date(now.getTime() + leaseMs), now]);
        jobs.push({ id: row.id, leaseId, token: row.token, title: row.title, body: row.body, data: row.data, attempts: row.attempts + 1, ticketId: row.ticket_id });
      }
      return jobs;
    });
  }
  async markPushAccepted(id: string, leaseId: string, input: { ticketId: string; checkAfter: Date }): Promise<void> {
    await this.pool.query("UPDATE tamaya.push_deliveries SET state='accepted',ticket_id=$3,next_attempt_at=$4,lease_id=NULL,lease_until=NULL,updated_at=clock_timestamp() WHERE id=$1 AND lease_id=$2 AND state='leased'", [id, leaseId, input.ticketId, input.checkAfter]);
  }
  async completePushJob(id: string, leaseId: string): Promise<void> {
    await this.pool.query("UPDATE tamaya.push_deliveries SET state='delivered',lease_id=NULL,lease_until=NULL,updated_at=clock_timestamp() WHERE id=$1 AND lease_id=$2 AND state='leased' AND ticket_id IS NOT NULL", [id, leaseId]);
  }
  async retryPushJob(id: string, leaseId: string, input: { code: string; notBefore: Date; resetTicket?: boolean }): Promise<void> {
    await this.pool.query("UPDATE tamaya.push_deliveries SET state=CASE WHEN $5 OR ticket_id IS NULL THEN 'pending' ELSE 'accepted' END,ticket_id=CASE WHEN $5 THEN NULL ELSE ticket_id END,next_attempt_at=$3,error_code=$4,lease_id=NULL,lease_until=NULL,updated_at=clock_timestamp() WHERE id=$1 AND lease_id=$2 AND state='leased'", [id, leaseId, input.notBefore, input.code.slice(0,100), input.resetTicket === true]);
  }
  async failPushJob(id: string, leaseId: string, code: string): Promise<void> {
    await this.pool.query("UPDATE tamaya.push_deliveries SET state='failed',error_code=$3,lease_id=NULL,lease_until=NULL,updated_at=clock_timestamp() WHERE id=$1 AND lease_id=$2 AND state='leased'", [id, leaseId, code.slice(0,100)]);
  }
  async disablePushDevice(token: string): Promise<void> {
    await this.pool.query('UPDATE tamaya.push_devices SET active=false,booking_updates=false,marketing=false,updated_at=clock_timestamp() WHERE token=$1', [token]);
  }
}
