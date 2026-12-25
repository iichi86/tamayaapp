import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type {
  DecidePickupReservation, PickupOffer, PickupReservation, PickupChatMessage, PickupChatPage,
  RegisterPushDevice, RequestPickupReservation, SavePickupOffer, TimeSaleInput, TimeSaleResult, PushTestCategory, PushTestStatus,
  PickupStaffDashboard, StaffReservationPage, StaffReservationPageInput, StaffReservationFilter, SetReservationAutoCancelPaused, WebPushSubscription,
} from '../../../shared/commerce.js';
import { PICKUP_POLICY_VERSION } from '../../../shared/commerce.js';
import { DomainError } from '../types.js';
import type { ProductionIdentity, ProductionMutation } from './types.js';
import { normalizePickupName, normalizePickupPhone } from '../../../shared/pickupContact.js';
import { isExpoPushToken, type PushDeliveryJob, type PushDeliveryStore } from './pushDispatcher.js';
import { reservationChatNotificationCopy, reservationNotificationCopy } from './reservationNotificationCopy.js';
import type { ServerNotice } from '../../../shared/contracts.js';
import { noticePushSchemaReady as storeNoticePushSchemaReady } from './storeUpdatesSchema.js';
import { menuLayoutSchemaReady as storeMenuLayoutSchemaReady, readMenuLayout, saveMenuLayoutInTransaction } from './menuLayoutDatabase.js';
import type { MenuLayout, SaveMenuLayout } from '../../../shared/menuLayout.js';
import { validWebPushSubscription, webPushSchemaReady } from './webPush.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (code: string, status: number, message: string): never => { throw new DomainError(code, status, message); };
const iso = (value: Date | string) => new Date(value).toISOString();
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const MINUTE = 60_000;
const activeStatuses = ['requested', 'approved'];
const lifecycleDeadline = (row: ReservationRow) => new Date(row.desired_pickup_at.getTime() + 30 * MINUTE);
const hasLifecycle = (row: ReservationRow) => row.pickup_policy_version === PICKUP_POLICY_VERSION;
const lifecycleDue = (row: ReservationRow, now: Date) => hasLifecycle(row) && Boolean(row.member_id) && activeStatuses.includes(row.status)
  && !row.auto_cancel_paused && lifecycleDeadline(row).getTime() <= now.getTime();
const effectiveStatus = (row: ReservationRow, now: Date): PickupReservation['status'] => !row.member_id && activeStatuses.includes(row.status) ? 'cancelled' : lifecycleDue(row, now) ? 'cancelled'
  : !hasLifecycle(row) && row.status === 'requested' && row.desired_pickup_at <= now ? 'expired' : row.status;
const EFFECTIVE_STATUS_SQL = `CASE WHEN r.member_id IS NULL AND r.status IN ('requested','approved') THEN 'cancelled'
  WHEN r.pickup_policy_version='${PICKUP_POLICY_VERSION}' AND r.status IN ('requested','approved') AND NOT r.auto_cancel_paused
  AND r.desired_pickup_at+interval '30 minutes'<=$2 THEN 'cancelled'
  WHEN r.pickup_policy_version IS DISTINCT FROM '${PICKUP_POLICY_VERSION}' AND r.status='requested' AND r.desired_pickup_at<=$2 THEN 'expired' ELSE r.status END`;
const staffFilters: StaffReservationFilter[] = ['all', 'requested', 'approved', 'today', 'overdue', 'held', 'history'];

type Store = { id: string; firebase_project_id: string };
type Member = { id: string; nickname: string; number: string };
type Context = { client: PoolClient; store: Store; now: Date; member: Member | null };
type OfferRow = { id: string; name: string; description: string; price_yen: number; published: boolean; version: number; updated_at: Date };
type ReservationRow = {
  id: string; store_id: string; member_id: string | null; offer_id: string; product_name: string; unit_price_yen: number;
  quantity: number; total_amount_yen: number; desired_pickup_at: Date; note: string; customer_name: string; customer_phone: string;
  status: PickupReservation['status']; version: number; payment_expires_at: Date | null; paid_at: Date | null;
  created_at: Date; updated_at: Date; nickname?: string | null; number?: string | null;
  pickup_policy_version?: string | null; auto_cancel_paused?: boolean; auto_cancel_paused_at?: Date | null; auto_cancelled_at?: Date | null;
};
type ChatRow = { id: string; reservation_id: string; sequence: number; sender_role: 'customer' | 'staff'; text: string; created_at: Date };
type PushTestRow = { id: string; category: PushTestCategory; state: PushTestStatus['state']; error_code: string | null; created_at: Date; updated_at: Date };
/** Physical-goods operations only. Card details are never stored by this API. */
export class PostgresCommerceDatabase implements PushDeliveryStore {
  constructor(readonly pool: Pool, private readonly options: { now?: () => Date; storeId?: string } = {}) {}

  async schemaReady(): Promise<boolean> {
    const result = await this.pool.query<{ ready: boolean }>("SELECT "
      + "to_regclass('tamaya.pickup_offers') IS NOT NULL AND to_regclass('tamaya.pickup_reservations') IS NOT NULL "
      + "AND to_regclass('tamaya.push_devices') IS NOT NULL AND to_regclass('tamaya.push_deliveries') IS NOT NULL "
      + "AND EXISTS(SELECT 1 FROM tamaya.schema_migrations WHERE version=5) "
      + "AND EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='pickup_reservations' AND column_name='customer_name' AND is_nullable='NO') "
      + "AND EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='pickup_reservations' AND column_name='customer_phone' AND is_nullable='NO') AS ready");
    return result.rows[0]?.ready === true;
  }
  async chatSchemaReady(): Promise<boolean> {
    const result = await this.pool.query<{ ready: boolean }>("SELECT to_regclass('tamaya.pickup_messages') IS NOT NULL "
      + "AND EXISTS(SELECT 1 FROM tamaya.schema_migrations WHERE version=6) "
      + "AND EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='pickup_messages' AND column_name='sequence' AND is_nullable='NO') AS ready");
    return result.rows[0]?.ready === true;
  }
  async lifecycleSchemaReady(): Promise<boolean> {
    const result = await this.pool.query<{ ready: boolean }>(`SELECT to_regclass('tamaya.pickup_lifecycle_events') IS NOT NULL
      AND EXISTS(SELECT 1 FROM tamaya.schema_migrations WHERE version=8)
      AND (SELECT count(*)=4 FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='pickup_reservations'
        AND column_name IN ('pickup_policy_version','auto_cancel_paused','auto_cancel_paused_at','auto_cancelled_at')) AS ready`);
    return result.rows[0]?.ready === true;
  }
  async noticePushSchemaReady(): Promise<boolean> {
    return await this.schemaReady() && await storeNoticePushSchemaReady(this.pool);
  }
  async menuLayoutSchemaReady(): Promise<boolean> { return storeMenuLayoutSchemaReady(this.pool); }
  async webPushSchemaReady(): Promise<boolean> { return webPushSchemaReady(this.pool); }
  async getMenuLayout(storeId: string, actor?: ProductionIdentity, staffView = false): Promise<MenuLayout> {
    if (!staffView) return readMenuLayout(this.pool, storeId);
    return this.tx(async client => {
      await this.authorize(client, storeId, actor!, true);
      return readMenuLayout(client, storeId, true);
    });
  }
  async saveMenuLayout(storeId: string, input: SaveMenuLayout, mutation: ProductionMutation): Promise<MenuLayout> {
    return this.mutate(storeId, mutation, true, async ({ client, now }) => {
      const result = await saveMenuLayoutInTransaction(client, storeId, input, now);
      await client.query('INSERT INTO tamaya.audit_log(id,store_id,actor_uid,action,target_id,created_at) VALUES($1,$2,$3,$4,$2,$5)',
        [randomUUID(), storeId, mutation.actor.uid, 'menu_layout_saved', now]);
      return { result };
    });
  }
  private async clock(client: PoolClient): Promise<Date> {
    return this.options.now?.() ?? (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0].now;
  }
  private async requireLifecycle(): Promise<void> {
    if (!await this.lifecycleSchemaReady()) fail('PICKUP_LIFECYCLE_NOT_READY', 503, '取り置きの時間管理は準備中です。');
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
        const saved = old.response as Partial<PickupReservation> | null;
        if (saved && saved.lifecycle?.policyVersion === PICKUP_POLICY_VERSION && typeof saved.id === 'string' && uuid.test(saved.id)) {
          const current = await this.reservationRow(client, storeId, saved.id, true);
          if (!staff && current.member_id !== auth.member?.id) fail('RESERVATION_NOT_FOUND', 404, '取り置きが見つかりません。');
          return this.reservation(current, await this.clock(client), staff) as T;
        }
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
    const status = effectiveStatus(row, now);
    return { id: row.id, offerId: row.offer_id, productName: row.product_name, unitPriceYen: row.unit_price_yen,
      quantity: row.quantity, totalAmountYen: row.total_amount_yen, desiredPickupAt: iso(row.desired_pickup_at), note: row.note,
      status, version: row.version, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
      customerName: row.customer_name, customerPhone: row.customer_phone,
      customer: exposeCustomer && row.nickname && row.number ? { nickname: row.nickname, number: row.number } : null,
      ...(hasLifecycle(row) ? { lifecycle: { policyVersion: row.pickup_policy_version!, autoCancelAt: iso(lifecycleDeadline(row)),
        autoCancelPaused: row.auto_cancel_paused === true, autoCancelPausedAt: row.auto_cancel_paused_at ? iso(row.auto_cancel_paused_at) : null,
        autoCancelledAt: row.auto_cancelled_at ? iso(row.auto_cancelled_at) : lifecycleDue(row, now) ? iso(lifecycleDeadline(row)) : null } } : {}) };

  }
  private async reservationRow(client: PoolClient, storeId: string, id: string, lock = false): Promise<ReservationRow> {
    if (!uuid.test(id)) fail('RESERVATION_NOT_FOUND', 404, '取り置きが見つかりません。');
    const row = (await client.query<ReservationRow>('SELECT r.*,m.nickname,m.number FROM tamaya.pickup_reservations r '
      + 'LEFT JOIN tamaya.members m ON m.store_id=r.store_id AND m.id=r.member_id WHERE r.store_id=$1 AND r.id=$2'
      + (lock ? ' FOR UPDATE OF r' : ''), [storeId, id])).rows[0];
    if (!row) fail('RESERVATION_NOT_FOUND', 404, '取り置きが見つかりません。'); return row;
  }
  private async enqueue(client: PoolClient, storeId: string, eventKey: string, audience: 'member' | 'staff', category: 'booking' | 'marketing' | 'notices',
    now: Date, title: string, body: string, data: Record<string, string>, memberId?: string | null, excludeUid?: string): Promise<number> {
    const result = await client.query<{ recipient_uid: string }>(
      'INSERT INTO tamaya.push_deliveries (id,store_id,device_id,recipient_uid,event_key,category,audience,title,body,data,next_attempt_at,created_at,updated_at) '
      + 'SELECT gen_random_uuid(),d.store_id,d.id,d.uid,$2,$3,$4,$5,$6,$7,$8,$8,$8 FROM tamaya.push_devices d JOIN tamaya.stores s ON s.id=d.store_id '
      + `WHERE d.store_id=$1 AND d.active AND CASE WHEN $3='marketing' THEN d.marketing ${category === 'notices' ? "WHEN $3='notices' THEN d.notices " : ''}ELSE d.booking_updates END `
      + "AND NOT EXISTS(SELECT 1 FROM tamaya.deletion_jobs j WHERE j.firebase_project_id=s.firebase_project_id AND j.uid=d.uid AND j.state='pending') "
      + "AND CASE WHEN $4='staff' THEN EXISTS(SELECT 1 FROM tamaya.staff st WHERE st.store_id=d.store_id AND st.uid=d.uid AND st.active) "
      + "ELSE EXISTS(SELECT 1 FROM tamaya.members m WHERE m.store_id=d.store_id AND m.uid=d.uid AND m.state='active' AND ($9::uuid IS NULL OR m.id=$9)) END "
      + 'AND ($10::text IS NULL OR d.uid<>$10) ON CONFLICT(store_id,event_key,device_id) DO NOTHING RETURNING recipient_uid',
      [storeId, eventKey, category, audience, title, body, JSON.stringify(data), now, memberId ?? null, excludeUid ?? null]);
    return new Set(result.rows.map(row => row.recipient_uid)).size;
  }
  private async reservationNotice(client: PoolClient, storeId: string, row: ReservationRow, now: Date, staff = true, customer = true): Promise<void> {
    const eventId = 'reservation:' + row.id + ':' + row.status + ':' + row.version;
    const data = { type: 'reservation', storeId, eventId, reservationId: row.id };
    if (staff) {
      const copy = reservationNotificationCopy(row.status, 'staff');
      await this.enqueue(client, storeId, eventId + ':staff', 'staff', 'booking', now, copy.title, copy.body, data);
    }
    if (customer && row.member_id) {
      const copy = reservationNotificationCopy(row.status, 'member');
      await this.enqueue(client, storeId, eventId + ':member', 'member', 'booking', now, copy.title, copy.body, data, row.member_id);
    }
  }
  async listOffers(storeId: string, actor?: ProductionIdentity, staffView = false): Promise<PickupOffer[]> {
    if (staffView) return this.tx(async (client) => {
      await this.authorize(client, storeId, actor!, true);
      return (await client.query<OfferRow>('SELECT * FROM tamaya.pickup_offers WHERE store_id=$1 ORDER BY updated_at DESC,id LIMIT 1000', [storeId])).rows.map(row => this.offer(row));
    });
    return (await this.pool.query<OfferRow>('SELECT * FROM tamaya.pickup_offers WHERE store_id=$1 AND published ORDER BY updated_at DESC,id LIMIT 1000', [storeId])).rows.map(row => this.offer(row));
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
    const customerName = normalizePickupName(input?.customerName);
    const customerPhone = normalizePickupPhone(input?.customerPhone);
    if (!customerName || !customerPhone) fail('INVALID_CONTACT', 400, 'お名前と電話番号を確認してください。');
    if (!input || !uuid.test(input.offerId) || !Number.isSafeInteger(input.expectedOfferVersion)
      || !Number.isSafeInteger(input.quantity) || input.quantity < 1 || input.quantity > 99 || typeof input.note !== 'string' || input.note.length > 500
      || typeof input.desiredPickupAt !== 'string' || !Number.isFinite(new Date(input.desiredPickupAt).getTime())) fail('INVALID_REQUEST', 400, '商品、数量、受取日時を確認してください。');
    if (input.acceptedPickupPolicyVersion !== undefined && input.acceptedPickupPolicyVersion !== PICKUP_POLICY_VERSION) fail('PICKUP_POLICY_REQUIRED', 409, '最新の取り置きルールを確認して同意してください。');
    if (input.acceptedPickupPolicyVersion !== undefined) await this.requireLifecycle();
    return this.mutate(storeId, mutation, false, async ({ client, member }) => {
      const now = await this.clock(client);
      const pickup = new Date(input.desiredPickupAt);
      if (pickup <= now || pickup.getTime() > now.getTime() + 30 * 86400_000) fail('INVALID_PICKUP_TIME', 400, '受取日時は今から30日以内を指定してください。');
      const offer = (await client.query<OfferRow>('SELECT * FROM tamaya.pickup_offers WHERE store_id=$1 AND id=$2 AND published FOR SHARE', [storeId, input.offerId])).rows[0];
      if (!offer) fail('OFFER_NOT_AVAILABLE', 404, '現在この商品はお申し込みできません。');
      if (offer.version !== input.expectedOfferVersion) fail('OFFER_CHANGED', 409, '価格や商品情報が変わりました。最新の表示を確認してください。');
      const total = offer.price_yen * input.quantity;
      if (!Number.isSafeInteger(total) || total > 100_000_000) fail('INVALID_REQUEST', 400, '数量を確認してください。');
      const count = (await client.query<{ count: string }>("SELECT count(*) AS count FROM tamaya.pickup_reservations WHERE store_id=$1 AND member_id=$2 AND status IN ('requested','approved') AND desired_pickup_at>$3", [storeId, member!.id, now])).rows[0];
      if (Number(count.count) >= 10) fail('TOO_MANY_RESERVATIONS', 409, '受付中のお取り置きが多いため、店舗へお問い合わせください。');
      const row = (await client.query<ReservationRow>(
        'INSERT INTO tamaya.pickup_reservations (id,store_id,member_id,offer_id,product_name,unit_price_yen,quantity,total_amount_yen,desired_pickup_at,note,customer_name,customer_phone,status,created_at,updated_at) '
        + "VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'requested',$13,$13) RETURNING *",
        [randomUUID(), storeId, member!.id, offer.id, offer.name, offer.price_yen, input.quantity, total, pickup, input.note.trim(), customerName, customerPhone, now])).rows[0];
      if (input.acceptedPickupPolicyVersion === PICKUP_POLICY_VERSION) {
        await client.query('UPDATE tamaya.pickup_reservations SET pickup_policy_version=$3 WHERE store_id=$1 AND id=$2', [storeId, row.id, PICKUP_POLICY_VERSION]);
        row.pickup_policy_version = PICKUP_POLICY_VERSION; row.auto_cancel_paused = false;
      }
      row.nickname = member!.nickname; row.number = member!.number;
      await this.reservationNotice(client, storeId, row, now, true, false);
      return { result: this.reservation(row, now), memberId: member!.id };
    });
  }
  async listReservations(storeId: string, actor: ProductionIdentity, staffView = false): Promise<PickupReservation[]> {
    return this.tx(async (client) => {
      const { member } = await this.authorize(client, storeId, actor, staffView);
      const rows = (await client.query<ReservationRow>('SELECT r.*,m.nickname,m.number FROM tamaya.pickup_reservations r '
        + 'LEFT JOIN tamaya.members m ON m.store_id=r.store_id AND m.id=r.member_id WHERE r.store_id=$1 '
        + (staffView ? '' : 'AND r.member_id=$2 ') + 'ORDER BY r.updated_at DESC,r.id LIMIT 100', staffView ? [storeId] : [storeId, member!.id])).rows;
      const now = await this.clock(client);
      return rows.map(row => this.reservation(row, now, staffView));
    });
  }
  async getStaffReservation(storeId: string, id: string, actor: ProductionIdentity): Promise<PickupReservation> {
    return this.tx(async client => {
      await this.authorize(client, storeId, actor, true);
      const row = await this.reservationRow(client, storeId, id);
      return this.reservation(row, await this.clock(client), true);
    });
  }

  private staffScope(storeId: string, now: Date) {
    const japanDate = new Date(now.getTime() + 9 * 60 * MINUTE).toISOString().slice(0, 10);
    const start = new Date(japanDate + 'T00:00:00+09:00');
    return { japanDate, parameters: [storeId, now, start, new Date(start.getTime() + 86_400_000)] };
  }
  private staffFilterSql(filter: StaffReservationFilter): string {
    const active = "effective_status IN ('requested','approved')";
    return { all: 'true', requested: "effective_status='requested'", approved: "effective_status='approved'",
      today: `${active} AND desired_pickup_at>=$3 AND desired_pickup_at<$4`,
      overdue: `${active} AND desired_pickup_at<=$2`, held: `${active} AND auto_cancel_paused`,
      history: "effective_status NOT IN ('requested','approved')" }[filter];
  }
  async getStaffDashboard(storeId: string, actor: ProductionIdentity): Promise<PickupStaffDashboard> {
    await this.requireLifecycle();
    return this.tx(async client => {
      await this.authorize(client, storeId, actor, true);
      const now = await this.clock(client), scope = this.staffScope(storeId, now);
      const columns = staffFilters.map(filter => `count(*) FILTER(WHERE ${this.staffFilterSql(filter)})::integer AS ${filter === 'all' ? 'all_count' : filter}`).join(',');
      const row = (await client.query<Record<string, number>>(`WITH scoped AS (
        SELECT r.*,${EFFECTIVE_STATUS_SQL} AS effective_status FROM tamaya.pickup_reservations r WHERE r.store_id=$1)
        SELECT ${columns} FROM scoped`, scope.parameters)).rows[0];
      return { now: iso(now), japanDate: scope.japanDate,
        counts: Object.fromEntries(staffFilters.map(filter => [filter, row[filter === 'all' ? 'all_count' : filter]])) as PickupStaffDashboard['counts'] };
    });
  }
  async listStaffReservationsPage(storeId: string, actor: ProductionIdentity, input: StaffReservationPageInput): Promise<StaffReservationPage> {
    await this.requireLifecycle();
    if (!input || !staffFilters.includes(input.filter) || (input.cursor !== undefined && (typeof input.cursor !== 'string' || input.cursor.length > 512))) fail('INVALID_RESERVATION_CURSOR', 400, '取り置き一覧を更新してください。');
    let cursor: { p: number; t: string; id: string; day?: string } | null = null;
    if (input.cursor) {
      try {
        const parsed = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8'));
        if (parsed.v !== 1 || parsed.store !== storeId || parsed.filter !== input.filter || ![0, 1, 2].includes(parsed.p)
          || typeof parsed.t !== 'string' || !/^-?\d{1,12}(?:\.\d{1,6})?$/.test(parsed.t) || !Number.isFinite(Number(parsed.t)) || !uuid.test(parsed.id)) throw new Error();
        cursor = parsed;
      } catch { fail('INVALID_RESERVATION_CURSOR', 400, '取り置き一覧を更新してください。'); }
    }
    return this.tx(async client => {
      await this.authorize(client, storeId, actor, true);
      const now = await this.clock(client), scope = this.staffScope(storeId, now);
      if (cursor && input.filter === 'today' && cursor.day !== scope.japanDate) fail('INVALID_RESERVATION_CURSOR', 400, '日付が変わりました。取り置き一覧を更新してください。');
      const scoped = `WITH bounds AS (SELECT $3::timestamptz AS day_start,$4::timestamptz AS day_end), effective AS (SELECT r.*,m.nickname,m.number,${EFFECTIVE_STATUS_SQL} AS effective_status
        FROM tamaya.pickup_reservations r LEFT JOIN tamaya.members m ON m.store_id=r.store_id AND m.id=r.member_id WHERE r.store_id=$1),
        scoped AS (SELECT *,${['today','overdue','held'].includes(input.filter) ? '0' : "CASE effective_status WHEN 'requested' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END"} AS sort_priority,
          CASE WHEN effective_status IN ('requested','approved') THEN extract(epoch FROM desired_pickup_at) ELSE -extract(epoch FROM updated_at) END AS sort_time FROM effective)`;
      const filtered = this.staffFilterSql(input.filter);
      const total = (await client.query<{ count: number }>(`${scoped} SELECT count(*)::integer AS count FROM scoped WHERE ${filtered}`, scope.parameters)).rows[0].count;
      const rows = (await client.query<ReservationRow & { sort_priority: number; sort_time: string }>(`${scoped} SELECT * FROM scoped WHERE ${filtered}
        AND ($5::integer IS NULL OR (sort_priority,sort_time,id)>($5::integer,$6::numeric,$7::uuid))
        ORDER BY sort_priority,sort_time,id LIMIT 101`, [...scope.parameters, cursor?.p ?? null, cursor?.t ?? null, cursor?.id ?? null])).rows;
      const selected = rows.slice(0, 100), last = selected.at(-1);
      const nextCursor = rows.length > 100 && last ? Buffer.from(JSON.stringify({ v: 1, store: storeId, filter: input.filter, ...(input.filter === 'today' ? { day: scope.japanDate } : {}), p: last.sort_priority, t: last.sort_time, id: last.id })).toString('base64url') : null;
      return { reservations: selected.map(row => this.reservation(row, now, true)), nextCursor, total, now: iso(now) };
    });
  }

  async setReservationAutoCancelPaused(storeId: string, id: string, input: SetReservationAutoCancelPaused, mutation: ProductionMutation): Promise<PickupReservation> {
    await this.requireLifecycle();
    if (!input || typeof input.paused !== 'boolean' || !Number.isSafeInteger(input.expectedVersion)
      || (input.confirmImmediateCancel !== undefined && typeof input.confirmImmediateCancel !== 'boolean')) fail('INVALID_REQUEST', 400, '自動キャンセルの設定を確認してください。');
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(mutation.idempotencyKey) || !mutation.fingerprint || mutation.fingerprint.length > 256) fail('IDEMPOTENCY_KEY_REQUIRED', 400, '操作を識別できません。');
    return this.tx(async client => {
      await this.authorize(client, storeId, mutation.actor, true);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [storeId + ':' + mutation.actor.uid + ':' + mutation.idempotencyKey]);
      const old = (await client.query<{ fingerprint: string; response: { kind?: string; reservationId?: string } }>('SELECT fingerprint,response FROM tamaya.idempotency WHERE store_id=$1 AND actor_uid=$2 AND key=$3', [storeId, mutation.actor.uid, mutation.idempotencyKey])).rows[0];
      if (old && (old.fingerprint !== mutation.fingerprint || old.response.kind !== 'pickup_auto_cancel' || old.response.reservationId !== id)) fail('IDEMPOTENCY_CONFLICT', 409, '前の操作と内容が異なります。画面を更新してください。');
      const row = await this.reservationRow(client, storeId, id, true);
      const now = await this.clock(client);
      // Replay the current authorized state, never a stale successful pause DTO.
      if (old) return this.reservation(row, now, true);
      if (!hasLifecycle(row) || !row.member_id || !activeStatuses.includes(row.status)
        || row.version !== input.expectedVersion || (input.paused && lifecycleDue(row, now))) fail('RESERVATION_CHANGED', 409, '取り置きの状態が変わりました。更新してご確認ください。');
      const autoCancel = !input.paused && lifecycleDeadline(row) <= now;
      if (autoCancel && input.confirmImmediateCancel !== true) fail('IMMEDIATE_CANCELLATION_CONFIRMATION_REQUIRED', 409, '受取時刻から30分を過ぎています。最新の状態を確認し、すぐに自動キャンセルする操作を選んでください。');
      const result = (await client.query<ReservationRow>(`UPDATE tamaya.pickup_reservations SET auto_cancel_paused=$3,
        auto_cancel_paused_at=CASE WHEN $3 THEN $4::timestamptz ELSE NULL END,
        status=CASE WHEN $5 THEN 'cancelled' ELSE status END, auto_cancelled_at=CASE WHEN $5 THEN $4::timestamptz ELSE auto_cancelled_at END,
        version=version+1,updated_at=$4 WHERE store_id=$1 AND id=$2 RETURNING *`, [storeId, id, input.paused, now, autoCancel])).rows[0];
      result.nickname = row.nickname; result.number = row.number;
      if (autoCancel) await this.queueLifecycleNotice(client, result, now, 'cancelled', 'staff');
      if (autoCancel) await this.queueLifecycleNotice(client, result, now, 'cancelled', 'member');
      await client.query('INSERT INTO tamaya.idempotency(store_id,actor_uid,key,fingerprint,member_id,response,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [storeId, mutation.actor.uid, mutation.idempotencyKey, mutation.fingerprint, row.member_id, JSON.stringify({ kind: 'pickup_auto_cancel', reservationId: id }), now]);
      return this.reservation(result, now, true);
    });
  }
  async decideReservation(storeId: string, id: string, input: DecidePickupReservation, mutation: ProductionMutation): Promise<PickupReservation> {
    if (!input || !['approve', 'reject'].includes(input.decision) || !Number.isSafeInteger(input.expectedVersion)) fail('INVALID_REQUEST', 400, '取り置きの状態を確認してください。');
    return this.mutate(storeId, mutation, true, async ({ client }) => {
      const row = await this.reservationRow(client, storeId, id, true);
      const now = await this.clock(client);
      if (row.version !== input.expectedVersion || effectiveStatus(row, now) !== 'requested' || !row.member_id) fail('RESERVATION_CHANGED', 409, '取り置きの状態が変わりました。更新してご確認ください。');
      if (!(await client.query("SELECT 1 FROM tamaya.members m JOIN tamaya.stores s ON s.id=m.store_id WHERE m.store_id=$1 AND m.id=$2 AND m.state='active' AND NOT EXISTS(SELECT 1 FROM tamaya.deletion_jobs j WHERE j.firebase_project_id=s.firebase_project_id AND j.uid=m.uid AND j.state='pending')", [storeId, row.member_id])).rowCount) fail('RESERVATION_CHANGED', 409, 'この会員の取り置きは受付できません。');
      const result = (await client.query<ReservationRow>('UPDATE tamaya.pickup_reservations SET status=$3,payment_expires_at=NULL,version=version+1,updated_at=$4 WHERE store_id=$1 AND id=$2 RETURNING *',
        [storeId, id, input.decision === 'approve' ? 'approved' : 'rejected', now])).rows[0];
      result.nickname = row.nickname; result.number = row.number;
      await this.reservationNotice(client, storeId, result, now, false, true);
      return { result: this.reservation(result, now, true), memberId: row.member_id };
    });
  }
  async collectReservation(storeId: string, id: string, expectedVersion: number, mutation: ProductionMutation): Promise<PickupReservation> {
    return this.mutate(storeId, mutation, true, async ({ client }) => {
      const row = await this.reservationRow(client, storeId, id, true);
      const now = await this.clock(client);
      if (!Number.isSafeInteger(expectedVersion) || row.version !== expectedVersion || effectiveStatus(row, now) !== 'approved') fail('RESERVATION_CHANGED', 409, '承認済みの取り置きだけお渡し済みにできます。');
      const result = (await client.query<ReservationRow>("UPDATE tamaya.pickup_reservations SET status='collected',collected_at=$3,version=version+1,updated_at=$3 WHERE store_id=$1 AND id=$2 RETURNING *", [storeId, id, now])).rows[0];
      result.nickname = row.nickname; result.number = row.number;
      await this.reservationNotice(client, storeId, result, now, false, true);
      return { result: this.reservation(result, now, true), memberId: row.member_id };
    });
  }

  private chatMessage(row: ChatRow): PickupChatMessage {
    return { id: row.id, reservationId: row.reservation_id, sequence: row.sequence, senderRole: row.sender_role, text: row.text, createdAt: iso(row.created_at) };
  }
  private async chatReservation(client: PoolClient, storeId: string, id: string, member: Member | null, staffView: boolean, lock = false): Promise<ReservationRow> {
    const row = await this.reservationRow(client, storeId, id, lock);
    if (!row.member_id || (!staffView && row.member_id !== member?.id)) fail('RESERVATION_NOT_FOUND', 404, '取り置きが見つかりません。');
    const owner = await client.query("SELECT 1 FROM tamaya.members m JOIN tamaya.stores s ON s.id=m.store_id WHERE m.store_id=$1 AND m.id=$2 AND m.state='active' "
      + "AND NOT EXISTS(SELECT 1 FROM tamaya.deletion_jobs j WHERE j.firebase_project_id=s.firebase_project_id AND j.uid=m.uid AND j.state='pending')", [storeId, row.member_id]);
    if (!owner.rowCount) fail('RESERVATION_NOT_FOUND', 404, '取り置きが見つかりません。');
    return row;
  }
  async listReservationMessages(storeId: string, id: string, actor: ProductionIdentity, staffView = false, before?: string): Promise<PickupChatPage> {
    if (before !== undefined && !uuid.test(before)) fail('INVALID_CHAT_CURSOR', 400, 'メッセージの読込位置を確認してください。');
    return this.tx(async (client, now) => {
      const { member } = await this.authorize(client, storeId, actor, staffView);
      const booking = await this.chatReservation(client, storeId, id, member, staffView);
      if (now.getTime() >= booking.desired_pickup_at.getTime() + 90 * 86_400_000) return { messages: [], nextCursor: null, canSend: false };
      let cursor: number | null = null;
      if (before) {
        const found = (await client.query<{ sequence: number }>('SELECT sequence FROM tamaya.pickup_messages WHERE store_id=$1 AND reservation_id=$2 AND id=$3', [storeId, id, before])).rows[0];
        if (!found) fail('INVALID_CHAT_CURSOR', 400, 'メッセージの読込位置を確認してください。');
        cursor = found.sequence;
      }
      const rows = (await client.query<ChatRow>('SELECT id,reservation_id,sequence,sender_role,text,created_at FROM tamaya.pickup_messages WHERE store_id=$1 AND reservation_id=$2 '
        + 'AND ($3::integer IS NULL OR sequence<$3) ORDER BY sequence DESC LIMIT 51', [storeId, id, cursor])).rows;
      const selected = rows.slice(0, 50);
      return { messages: selected.slice().reverse().map(row => this.chatMessage(row)), nextCursor: rows.length > 50 ? selected[selected.length - 1].id : null, canSend: true };
    });
  }
  async sendReservationMessage(storeId: string, id: string, text: string, mutation: ProductionMutation, staffView = false): Promise<PickupChatMessage> {
    if (typeof text !== 'string' || !text.trim() || text.trim().length > 1000 || text.includes('\0')) fail('INVALID_REQUEST', 400, 'メッセージは1〜1000文字で入力してください。');
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(mutation.idempotencyKey) || !mutation.fingerprint || mutation.fingerprint.length > 256) fail('IDEMPOTENCY_KEY_REQUIRED', 400, '操作を識別できません。');
    return this.tx(async (client, now) => {
      // Chat does not mutate member balances. A shared member lock also keeps
      // staff receipt FK checks compatible while the booking lock sequences messages.
      const { member } = await this.authorize(client, storeId, mutation.actor, staffView);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [storeId + ':' + mutation.actor.uid + ':' + mutation.idempotencyKey]);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['pickup-chat-rate:' + storeId + ':' + mutation.actor.uid]);
      const booking = await this.chatReservation(client, storeId, id, member, staffView, true);
      if (now.getTime() >= booking.desired_pickup_at.getTime() + 90 * 86_400_000) fail('CHAT_CLOSED', 409, 'この取り置きのメッセージ受付は終了しています。');
      const previous = (await client.query<{ fingerprint: string; response: { kind?: string; reservationId?: string; messageId?: string } }>('SELECT fingerprint,response FROM tamaya.idempotency WHERE store_id=$1 AND actor_uid=$2 AND key=$3', [storeId, mutation.actor.uid, mutation.idempotencyKey])).rows[0];
      if (previous) {
        if (previous.fingerprint !== mutation.fingerprint || previous.response.kind !== 'pickup_message' || previous.response.reservationId !== id || !uuid.test(previous.response.messageId ?? '')) fail('IDEMPOTENCY_CONFLICT', 409, '前の操作と内容が異なります。画面を更新してください。');
        const original = (await client.query<ChatRow>('SELECT id,reservation_id,sequence,sender_role,text,created_at FROM tamaya.pickup_messages WHERE store_id=$1 AND reservation_id=$2 AND id=$3', [storeId, id, previous.response.messageId])).rows[0];
        if (!original) fail('CHAT_CLOSED', 409, 'このメッセージは現在表示できません。');
        return this.chatMessage(original);
      }
      const rate = (await client.query<{ count: number }>('SELECT count(*)::integer AS count FROM tamaya.pickup_messages WHERE store_id=$1 AND sender_uid=$2 AND created_at>$3', [storeId, mutation.actor.uid, new Date(now.getTime() - 60_000)])).rows[0].count;
      if (rate >= 30) fail('CHAT_RATE_LIMITED', 429, 'メッセージの送信が多いため、少し待ってからお試しください。');
      const next = (await client.query<{ sequence: number }>('SELECT COALESCE(max(sequence),0)+1 AS sequence FROM tamaya.pickup_messages WHERE store_id=$1 AND reservation_id=$2', [storeId, id])).rows[0].sequence;
      const row = (await client.query<ChatRow>('INSERT INTO tamaya.pickup_messages(id,store_id,reservation_id,sequence,sender_role,sender_uid,text,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',
        [randomUUID(), storeId, id, next, staffView ? 'staff' : 'customer', mutation.actor.uid, text.trim(), now])).rows[0];
      const receipt = { kind: 'pickup_message', reservationId: id, messageId: row.id };
      await client.query('INSERT INTO tamaya.idempotency(store_id,actor_uid,key,fingerprint,member_id,response,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [storeId, mutation.actor.uid, mutation.idempotencyKey, mutation.fingerprint, booking.member_id, JSON.stringify(receipt), now]);
      await client.query('UPDATE tamaya.pickup_reservations SET updated_at=$3 WHERE store_id=$1 AND id=$2', [storeId, id, now]);
      const eventId = 'message:' + row.id;
      const copy = reservationChatNotificationCopy(staffView);
      await this.enqueue(client, storeId, eventId, staffView ? 'member' : 'staff', 'booking', now, copy.title,
        copy.body, { type: 'reservation', storeId, eventId, reservationId: id }, staffView ? booking.member_id : null, mutation.actor.uid);
      return this.chatMessage(row);
    });
  }

  async registerPushDevice(storeId: string, input: RegisterPushDevice, mutation: ProductionMutation): Promise<{ registered: true }> {
    if (!input || !uuid.test(input.installationId) || !['ios', 'android', 'web'].includes(input.platform)
      || typeof input.bookingUpdates !== 'boolean' || typeof input.marketing !== 'boolean'
      || (input.notices !== undefined && typeof input.notices !== 'boolean')) fail('INVALID_REQUEST', 400, '通知設定を確認してください。');
    if (input.platform === 'web' ? !validWebPushSubscription(input.subscription) || !uuid.test(input.bindingId)
      || Object.hasOwn(input, 'token') : !isExpoPushToken(input.token) || Object.hasOwn(input, 'subscription') || Object.hasOwn(input, 'bindingId')) {
      fail('INVALID_REQUEST', 400, '通知設定を確認してください。');
    }
    if (input.platform === 'web' && !await this.webPushSchemaReady()) fail('WEB_PUSH_NOT_READY', 503, 'Web版の通知配信は準備中です。');
    const token = input.platform === 'web' ? 'webpush:' + hash(input.subscription.endpoint) : input.token;
    const noticeReady = await this.noticePushSchemaReady();
    if (input.notices === true && !noticeReady) fail('NOTICE_PUSH_NOT_READY', 503, 'お店のお知らせ通知は準備中です。');
    return this.tx(async (client, now) => {
      const staff = (await client.query('SELECT 1 FROM tamaya.staff WHERE store_id=$1 AND uid=$2 AND active', [storeId, mutation.actor.uid])).rowCount;
      await this.authorize(client, storeId, mutation.actor, Boolean(staff));
      for (const key of ['push-install:' + storeId + ':' + input.installationId, 'push-token:' + hash(token)].sort()) {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [key]);
      }
      await client.query('DELETE FROM tamaya.push_devices WHERE store_id=$1 AND installation_id=$2 AND token<>$3', [storeId, input.installationId, token]);
      const device = await client.query<{ id: string }>(`INSERT INTO tamaya.push_devices(id,store_id,installation_id,uid,token,platform,booking_updates,marketing,active,created_at,updated_at${noticeReady ? ',notices' : ''}) `
        + `VALUES($1,$2,$3,$4,$5,$6,$7,$8,true,$9,$9${noticeReady ? ',$10' : ''}) ON CONFLICT(token) DO UPDATE SET `
        + 'store_id=EXCLUDED.store_id,installation_id=EXCLUDED.installation_id,uid=EXCLUDED.uid,platform=EXCLUDED.platform,'
        + `booking_updates=EXCLUDED.booking_updates,marketing=EXCLUDED.marketing,active=true,updated_at=EXCLUDED.updated_at${noticeReady ? ',notices=EXCLUDED.notices' : ''} RETURNING id`,
        [randomUUID(), storeId, input.installationId, mutation.actor.uid, token, input.platform, input.bookingUpdates, input.marketing, now,
          ...(noticeReady ? [input.notices === true] : [])]);
      if (input.platform === 'web') {
        await client.query(`INSERT INTO tamaya.web_push_subscriptions(device_id,subscription,binding_id,created_at) VALUES($1,$2::jsonb,$3,$4)
          ON CONFLICT(device_id) DO UPDATE SET subscription=EXCLUDED.subscription,binding_id=EXCLUDED.binding_id`,
          [device.rows[0].id, JSON.stringify(input.subscription), input.bindingId, now]);
      }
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
  private pushTestStatus(row: PushTestRow): PushTestStatus {
    // A provider receipt is not proof that a handset displayed or received a banner.
    const code = row.error_code;
    const safeCode = code && (/^(?:EXPO|WEB_PUSH)_HTTP_[1-5]\d\d$/.test(code) || [
      'recipient_inactive', 'DEVICE_NOT_REGISTERED', 'EXPO_INVALIDCREDENTIALS', 'EXPO_DEVELOPERERROR',
      'EXPO_PROVIDERERROR', 'EXPO_EXPOERROR', 'EXPO_MESSAGERATEEXCEEDED', 'EXPO_MESSAGETOOBIG',
      'EXPO_PROVIDER_ERROR', 'EXPO_NETWORK_ERROR', 'EXPO_TIMEOUT', 'EXPO_RECEIPT_PENDING',
      'EXPO_INVALID_RESPONSE', 'EXPO_REQUEST_FAILED', 'EXPO_INVALID_TICKET', 'INVALID_PUSH_JOB',
      'INVALID_PUSH_MESSAGE', 'INVALID_PUSH_DATA', 'MESSAGE_TOO_BIG',
      'WEB_PUSH_NOT_CONFIGURED', 'WEB_PUSH_NETWORK_ERROR', 'INVALID_WEB_PUSH_SUBSCRIPTION', 'EXPO_NOT_CONFIGURED',
    ].includes(code)) ? code : code ? 'PUSH_DELIVERY_ERROR' : null;
    return { id: row.id, category: row.category, state: row.state, errorCode: safeCode, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) };
  }
  private async ownPushTest(client: PoolClient, storeId: string, id: string, uid: string): Promise<PushTestStatus> {
    if (!uuid.test(id)) fail('PUSH_TEST_NOT_FOUND', 404, 'テスト通知が見つかりません。');
    const row = (await client.query<PushTestRow>('SELECT q.id,q.category,q.state,q.error_code,q.created_at,q.updated_at '
      + 'FROM tamaya.push_deliveries q JOIN tamaya.push_devices d ON d.id=q.device_id '
      + "WHERE q.store_id=$1 AND q.id=$2 AND q.recipient_uid=$3 AND q.event_key='device-test:' || q.id::text "
      + "AND q.data->>'type'='test' AND d.uid=$3 AND d.store_id=q.store_id", [storeId, id, uid])).rows[0];
    if (!row) fail('PUSH_TEST_NOT_FOUND', 404, 'テスト通知が見つかりません。');
    return this.pushTestStatus(row);
  }
  async getPushTest(storeId: string, id: string, actor: ProductionIdentity): Promise<PushTestStatus> {
    return this.tx(async client => {
      const staff = (await client.query('SELECT 1 FROM tamaya.staff WHERE store_id=$1 AND uid=$2 AND active', [storeId, actor.uid])).rowCount;
      await this.authorize(client, storeId, actor, Boolean(staff));
      return this.ownPushTest(client, storeId, id, actor.uid);
    });
  }
  /** Only the caller's selected installation can be targeted. The fixed ten-second
   * delay lets them leave/lock the app; no customer broadcast or arbitrary timer is used. */
  async queuePushTest(storeId: string, installationId: string, category: PushTestCategory, mutation: ProductionMutation): Promise<PushTestStatus> {
    if (!uuid.test(installationId) || !['booking', 'marketing', 'notices'].includes(category)) fail('INVALID_REQUEST', 400, '通知テストの設定を確認してください。');
    if (category === 'notices' && !await this.noticePushSchemaReady()) fail('NOTICE_PUSH_NOT_READY', 503, 'お店のお知らせ通知は準備中です。');
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(mutation.idempotencyKey) || !mutation.fingerprint || mutation.fingerprint.length > 256) fail('IDEMPOTENCY_KEY_REQUIRED', 400, '操作を識別できません。');
    return this.tx(async (client, now) => {
      const uid = mutation.actor.uid;
      const staff = Boolean((await client.query('SELECT 1 FROM tamaya.staff WHERE store_id=$1 AND uid=$2 AND active', [storeId, uid])).rowCount);
      const auth = await this.authorize(client, storeId, mutation.actor, staff);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['push-install:' + storeId + ':' + installationId]);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [storeId + ':' + uid + ':' + mutation.idempotencyKey]);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['push-test-rate:' + storeId + ':' + uid]);
      const device = (await client.query<{ id: string; booking_updates: boolean; marketing: boolean; notices?: boolean }>(
        `SELECT id,booking_updates,marketing${category === 'notices' ? ',notices' : ''} FROM tamaya.push_devices WHERE store_id=$1 AND installation_id=$2 AND uid=$3 AND active FOR SHARE`, [storeId, installationId, uid])).rows[0];
      if (!device) fail('PUSH_DEVICE_NOT_REGISTERED', 409, 'この端末の通知登録を完了してください。');
      if (!(category === 'notices' ? device.notices === true : category === 'marketing' ? device.marketing : device.booking_updates)) fail('PUSH_TEST_OPT_IN_REQUIRED', 409, 'テストする種類の通知をオンにしてください。');
      const previous = (await client.query<{ fingerprint: string; response: { kind?: string; pushTestId?: string; installationId?: string; category?: string } }>(
        'SELECT fingerprint,response FROM tamaya.idempotency WHERE store_id=$1 AND actor_uid=$2 AND key=$3', [storeId, uid, mutation.idempotencyKey])).rows[0];
      if (previous) {
        if (previous.fingerprint !== mutation.fingerprint || previous.response.kind !== 'push_test' || previous.response.installationId !== installationId
          || previous.response.category !== category || !uuid.test(previous.response.pushTestId ?? '')) fail('IDEMPOTENCY_CONFLICT', 409, '前の操作と内容が異なります。');
        return this.ownPushTest(client, storeId, previous.response.pushTestId!, uid);
      }
      const rate = (await client.query<{ count: number }>("SELECT count(*)::integer AS count FROM tamaya.push_deliveries WHERE store_id=$1 AND recipient_uid=$2 AND event_key LIKE 'device-test:%' AND created_at>$3",
        [storeId, uid, new Date(now.getTime() - 60_000)])).rows[0].count;
      if (rate >= 3) fail('PUSH_TEST_RATE_LIMITED', 429, '通知テストは1分に3回までです。少し待ってからお試しください。');
      const id = randomUUID();
      await client.query('INSERT INTO tamaya.push_deliveries(id,store_id,device_id,recipient_uid,event_key,category,audience,title,body,data,next_attempt_at,created_at,updated_at) '
        + 'VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12)',
        [id, storeId, device.id, uid, 'device-test:' + id, category, staff ? 'staff' : 'member', category === 'notices' ? 'むさしの玉屋・お知らせ通知テスト' : 'むさしの玉屋・通知テスト',
          'この端末だけに送信したテスト通知です。', JSON.stringify({ type: 'test', storeId, eventId: 'push-test:' + id, category }), new Date(now.getTime() + 10_000), now]);
      await client.query('INSERT INTO tamaya.idempotency(store_id,actor_uid,key,fingerprint,member_id,response,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [storeId, uid, mutation.idempotencyKey, mutation.fingerprint, auth.member?.id ?? null, JSON.stringify({ kind: 'push_test', pushTestId: id, installationId, category }), now]);
      return this.ownPushTest(client, storeId, id, uid);
    });
  }
  /** Persist the public notice and its delivery outbox in one staff transaction. */
  async saveNoticeAndNotify(storeId: string, input: { id?: string; title: string; body: string; expectedVersion?: number }, mutation: ProductionMutation): Promise<ServerNotice> {
    if (!input || typeof input.title !== 'string' || !input.title.trim() || input.title.trim().length > 80
      || typeof input.body !== 'string' || !input.body.trim() || input.body.trim().length > 1000
      || input.title.includes('\0') || input.body.includes('\0')
      || (input.id !== undefined && (!uuid.test(input.id) || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion! < 1))) {
      fail('INVALID_NOTICE', 400, 'お知らせの見出し、本文、版を確認してください。');
    }
    if (!await this.noticePushSchemaReady()) fail('NOTICE_PUSH_NOT_READY', 503, 'お店のお知らせ通知は準備中です。');
    return this.mutate<ServerNotice>(storeId, mutation, true, async ({ client, now }) => {
      type NoticeRow = { id: string; title: string; body: string; updated_at: Date; version: number; last_notified_version: number };
      const title = input.title.trim(), body = input.body.trim();
      let row: NoticeRow;
      if (input.id) {
        const current = (await client.query<NoticeRow>('SELECT * FROM tamaya.notices WHERE store_id=$1 AND id=$2 FOR UPDATE', [storeId, input.id])).rows[0];
        if (!current) fail('NOTICE_NOT_FOUND', 404, 'お知らせが見つかりません。');
        if (current.version !== input.expectedVersion) fail('NOTICE_CHANGED', 409, 'お知らせが更新されています。読み込み直してください。');
        row = current;
        if (title !== current.title || body !== current.body) row = (await client.query<NoticeRow>(
          'UPDATE tamaya.notices SET title=$3,body=$4,version=version+1,updated_at=$5 WHERE store_id=$1 AND id=$2 RETURNING *',
          [storeId, input.id, title, body, now])).rows[0];
      } else row = (await client.query<NoticeRow>('INSERT INTO tamaya.notices(id,store_id,title,body,updated_at) VALUES($1,$2,$3,$4,$5) RETURNING *',
        [randomUUID(), storeId, title, body, now])).rows[0];
      const notice = { id: row.id, title: row.title, body: row.body, version: row.version, updatedAt: iso(row.updated_at) };
      if (row.last_notified_version >= row.version) return { result: { ...notice, push: { queued: false, recipients: 0, alreadyNotified: true } } };
      const eventId = `notice:${row.id}:${row.version}`;
      const preview = Array.from(row.body).slice(0, 200).join('');
      const recipients = await this.enqueue(client, storeId, eventId, 'member', 'notices', now, row.title, preview,
        { type: 'notice', storeId, eventId, noticeId: row.id, noticeVersion: String(row.version) });
      await client.query('UPDATE tamaya.notices SET last_notified_version=version WHERE store_id=$1 AND id=$2', [storeId, row.id]);
      return { result: { ...notice, push: { queued: recipients > 0, recipients } } };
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
  async expirePendingReservations(): Promise<number> {
    if (!await this.schemaReady()) return 0;
    const lifecycleReady = await this.lifecycleSchemaReady();
    return this.tx(async (client, now) => {
      const rows = (await client.query<ReservationRow>("UPDATE tamaya.pickup_reservations SET status='expired',version=version+1,updated_at=$1 "
        + "WHERE ($2::text IS NULL OR store_id=$2) AND status='requested' AND desired_pickup_at<=$1 " + (lifecycleReady ? 'AND pickup_policy_version IS NULL ' : '') + 'RETURNING *', [now, this.options.storeId ?? null])).rows;
      for (const row of rows) await this.reservationNotice(client, row.store_id, row, now);
      return rows.length;
    });
  }

  private async queueLifecycleNotice(client: PoolClient, row: ReservationRow, now: Date,
    phase: 'pending10' | 'pending30' | 'before' | 'overdue' | 'cancelled', audience: 'staff' | 'member'): Promise<number> {
    const key = phase + ':' + audience;
    const inserted = await client.query('INSERT INTO tamaya.pickup_lifecycle_events(store_id,reservation_id,event_key,created_at) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
      [row.store_id, row.id, key, now]);
    if (!inserted.rowCount) return 0;
    const copy = phase === 'before'
      ? { title: audience === 'staff' ? 'まもなくお渡し予定です' : 'お受け取りの時刻が近づいています', body: audience === 'staff'
        ? '受取希望時刻が近づいています。受付状況と商品の準備をアプリでご確認ください。'
        : 'お取り置きの受取希望時刻が近づいています。遅れる場合はお店へご連絡ください。' }
      : phase === 'overdue'
        ? { title: '受取希望時刻を過ぎています', body: audience === 'staff'
          ? '受取希望時刻を過ぎたお取り置きがあります。お渡し状況とお客様からの連絡をアプリでご確認ください。'
          : '受取希望時刻を過ぎています。取り置きの最新状況をアプリで確認し、遅れる場合はお店へご連絡ください。' }
        : phase === 'cancelled'
          ? { title: audience === 'staff' ? '30分超過で自動キャンセルしました' : 'お取り置きを自動キャンセルしました', body: audience === 'staff'
            ? '受取希望時刻から30分を過ぎたため、お取り置きを自動キャンセルしました。お客様との連絡はチャットでご確認いただけます。'
            : '受取希望時刻から30分を過ぎたため、お取り置きを自動キャンセルしました。ご不明な点はアプリのチャットでお店へご連絡ください。' }
          : { title: '未対応のお取り置きがあります', body: '受付可否へのお返事がまだ完了していません。アプリで内容をご確認ください。' };
    const eventId = 'pickup-lifecycle:' + row.id + ':' + key;
    await this.enqueue(client, row.store_id, eventId, audience, 'booking', now, copy.title, copy.body,
      { type: 'reservation', storeId: row.store_id, eventId, reservationId: row.id }, audience === 'member' ? row.member_id : null);
    return 1;
  }

  /** Atomic ledger+queue+soft cancellation. Already processed rows cannot starve later pages. */
  async processPickupLifecycle(): Promise<number> {
    if (!await this.schemaReady() || !await this.lifecycleSchemaReady()) return 0;
    const candidates = await this.tx(async (client, now) => (await client.query<{ id: string; store_id: string; member_id: string }>(`
      SELECT r.id,r.store_id,r.member_id FROM tamaya.pickup_reservations r
      WHERE ($2::text IS NULL OR r.store_id=$2) AND r.pickup_policy_version=$3 AND r.member_id IS NOT NULL
        AND r.status IN ('requested','approved') AND (
          (NOT r.auto_cancel_paused AND r.desired_pickup_at+interval '30 minutes'<=$1)
          OR (r.desired_pickup_at<=$1 AND (
            NOT EXISTS(SELECT 1 FROM tamaya.pickup_lifecycle_events e WHERE e.store_id=r.store_id AND e.reservation_id=r.id AND e.event_key='overdue:staff')
            OR (r.status='approved' AND NOT EXISTS(SELECT 1 FROM tamaya.pickup_lifecycle_events e WHERE e.store_id=r.store_id AND e.reservation_id=r.id AND e.event_key='overdue:member'))))
          OR (r.desired_pickup_at>$1 AND r.desired_pickup_at<=$1+interval '30 minutes' AND (
            NOT EXISTS(SELECT 1 FROM tamaya.pickup_lifecycle_events e WHERE e.store_id=r.store_id AND e.reservation_id=r.id AND e.event_key='before:staff')
            OR (r.status='approved' AND NOT EXISTS(SELECT 1 FROM tamaya.pickup_lifecycle_events e WHERE e.store_id=r.store_id AND e.reservation_id=r.id AND e.event_key='before:member'))))
          OR (r.status='requested' AND r.desired_pickup_at>$1+interval '30 minutes' AND r.created_at+interval '10 minutes'<=$1 AND
            NOT EXISTS(SELECT 1 FROM tamaya.pickup_lifecycle_events e WHERE e.store_id=r.store_id AND e.reservation_id=r.id
              AND e.event_key=CASE WHEN r.created_at+interval '30 minutes'<=$1 THEN 'pending30:staff' ELSE 'pending10:staff' END))
        ) ORDER BY CASE WHEN NOT r.auto_cancel_paused AND r.desired_pickup_at+interval '30 minutes'<=$1 THEN 0 ELSE 1 END,r.desired_pickup_at,r.id LIMIT 200`,
      [now, this.options.storeId ?? null, PICKUP_POLICY_VERSION])).rows);
    let processed = 0;
    let firstFailure: unknown;
    let failed = false;
    for (let offset = 0; offset < candidates.length; offset += 4) {
      const results = await Promise.allSettled(candidates.slice(offset, offset + 4).map(candidate => this.tx(async client => {
        // Same outer lock order as withdrawal; the clock is sampled only after
        // these locks and the reservation lock have been obtained.
        if (!(await client.query('SELECT id FROM tamaya.stores WHERE id=$1 FOR SHARE', [candidate.store_id])).rowCount) return 0;
        await client.query('SELECT id FROM tamaya.members WHERE store_id=$1 AND id=$2 FOR SHARE', [candidate.store_id, candidate.member_id]);
        const row = await this.reservationRow(client, candidate.store_id, candidate.id, true);
        const now = await this.clock(client);
        if (!hasLifecycle(row) || !row.member_id || !activeStatuses.includes(row.status)) return 0;
        if (lifecycleDue(row, now)) {
          const cancelled = (await client.query<ReservationRow>(`UPDATE tamaya.pickup_reservations SET status='cancelled',auto_cancelled_at=$3,
            version=version+1,updated_at=$3 WHERE store_id=$1 AND id=$2 RETURNING *`, [row.store_id, row.id, now])).rows[0];
          await this.queueLifecycleNotice(client, cancelled, now, 'cancelled', 'staff');
          await this.queueLifecycleNotice(client, cancelled, now, 'cancelled', 'member');
          return 1;
        }
        if (row.desired_pickup_at <= now) {
          let count = await this.queueLifecycleNotice(client, row, now, 'overdue', 'staff');
          if (row.status === 'approved') count += await this.queueLifecycleNotice(client, row, now, 'overdue', 'member');
          return count;
        }
        if (row.desired_pickup_at.getTime() <= now.getTime() + 30 * MINUTE) {
          let count = await this.queueLifecycleNotice(client, row, now, 'before', 'staff');
          if (row.status === 'approved') count += await this.queueLifecycleNotice(client, row, now, 'before', 'member');
          return count;
        }
        if (row.status === 'requested' && row.created_at.getTime() + 10 * MINUTE <= now.getTime()) {
          return this.queueLifecycleNotice(client, row, now,
            row.created_at.getTime() + 30 * MINUTE <= now.getTime() ? 'pending30' : 'pending10', 'staff');
        }
        return 0;
      })));
      for (const result of results) {
        if (result.status === 'fulfilled') processed += result.value;
        else if (!failed) { failed = true; firstFailure = result.reason; }
      }
    }
    if (failed) throw firstFailure;
    return processed;
  }

  private lifecyclePushEligible(row: ReservationRow | undefined, storeId: string, eventKey: string, now: Date): boolean {
    const match = /^pickup-lifecycle:([0-9a-f-]{36}):(pending10|pending30|before|overdue|cancelled):(staff|member)$/i.exec(eventKey);
    if (!match) return !eventKey.startsWith('pickup-lifecycle:');
    if (!row || row.store_id !== storeId || !row.member_id || !hasLifecycle(row)) return false;
    const phase = match[2], audience = match[3];
    if (phase === 'cancelled') return row.status === 'cancelled' && Boolean(row.auto_cancelled_at);
    if (!activeStatuses.includes(row.status) || lifecycleDue(row, now) || (audience === 'member' && row.status !== 'approved')) return false;
    if (phase === 'before') return now < row.desired_pickup_at;
    if (phase === 'overdue') return now >= row.desired_pickup_at;
    if (row.status !== 'requested' || now.getTime() >= row.desired_pickup_at.getTime() - 30 * MINUTE) return false;
    return phase === 'pending10' ? now.getTime() < row.created_at.getTime() + 30 * MINUTE : true;
  }

  /** Contact details and their cached mutation receipts have the same retention. */
  async purgeOldReservationContacts(): Promise<number> {
    if (!await this.schemaReady()) return 0;
    return this.tx(async (client, now) => {
      // Deletion locks stores before members/receipts/orders. Use that same
      // outer lock order so receipt scrubbing cannot deadlock with withdrawal.
      await client.query('SELECT id FROM tamaya.stores WHERE ($1::text IS NULL OR id=$1) ORDER BY id FOR SHARE', [this.options.storeId ?? null]);
      const cutoff = new Date(now.getTime() - 90 * 86_400_000);
      const old = (await client.query<{ id: string; store_id: string }>(
        "SELECT r.id,r.store_id FROM tamaya.pickup_reservations r WHERE ($2::text IS NULL OR r.store_id=$2) AND desired_pickup_at<=$1 "
        + "AND (customer_name<>'' OR customer_phone<>'' OR note<>'' OR EXISTS (SELECT 1 FROM tamaya.idempotency i WHERE i.store_id=r.store_id AND i.response->>'id'=r.id::text "
        + "AND (COALESCE(i.response->>'customerName','')<>'' OR COALESCE(i.response->>'customerPhone','')<>'' OR COALESCE(i.response->>'note','')<>'' OR (i.response ? 'customer' AND i.response->'customer' IS DISTINCT FROM 'null'::jsonb)))) FOR UPDATE OF r", [cutoff, this.options.storeId ?? null])).rows;
      if (!old.length) return 0;
      const ids = old.map(row => row.id);
      await client.query("UPDATE tamaya.idempotency i SET response=i.response || '{\"customerName\":\"\",\"customerPhone\":\"\",\"note\":\"\",\"customer\":null}'::jsonb "
        + "FROM tamaya.pickup_reservations r WHERE r.id=ANY($1::uuid[]) AND i.store_id=r.store_id AND i.response->>'id'=r.id::text", [ids]);
      await client.query("UPDATE tamaya.pickup_reservations SET customer_name='',customer_phone='',note='' WHERE id=ANY($1::uuid[])", [ids]);
      return old.length;
    });
  }

  async purgeExpiredReservationMessages(): Promise<number> {
    if (!await this.schemaReady() || !await this.chatSchemaReady()) return 0;
    return this.tx(async (client, now) => {
      await client.query('SELECT id FROM tamaya.stores WHERE ($1::text IS NULL OR id=$1) ORDER BY id FOR SHARE', [this.options.storeId ?? null]);
      const cutoff = new Date(now.getTime() - 90 * 86_400_000);
      const old = (await client.query<{ id: string }>("SELECT r.id FROM tamaya.pickup_reservations r WHERE ($2::text IS NULL OR r.store_id=$2) AND (r.member_id IS NULL OR r.desired_pickup_at<=$1) "
        + "AND (EXISTS(SELECT 1 FROM tamaya.pickup_messages m WHERE m.store_id=r.store_id AND m.reservation_id=r.id) OR EXISTS(SELECT 1 FROM tamaya.idempotency i WHERE i.store_id=r.store_id AND i.response->>'reservationId'=r.id::text)) FOR UPDATE OF r", [cutoff, this.options.storeId ?? null])).rows;
      if (!old.length) return 0;
      const ids = old.map(row => row.id);
      await client.query("DELETE FROM tamaya.idempotency i USING tamaya.pickup_reservations r WHERE r.id=ANY($1::uuid[]) AND i.store_id=r.store_id AND i.response->>'reservationId'=r.id::text", [ids]);
      const removed = await client.query('DELETE FROM tamaya.pickup_messages WHERE reservation_id=ANY($1::uuid[])', [ids]);
      return removed.rowCount ?? 0;
    });
  }

  async claimPushJobs(limit: number, leaseSeconds: number, transports: Array<'expo' | 'web'> = ['expo']): Promise<PushDeliveryJob[]> {
    if (!await this.schemaReady()) return [];
    const noticeReady = await this.noticePushSchemaReady();
    const webReady = await this.webPushSchemaReady();
    const count = Number.isFinite(limit) ? Math.max(1, Math.min(100, Math.floor(limit))) : 100;
    const leaseMs = (Number.isFinite(leaseSeconds) ? Math.max(5, Math.min(300, Math.floor(leaseSeconds))) : 30) * 1000;
    return this.tx(async (client, now) => {
      const rows = (await client.query<{
        id: string; store_id: string; event_key: string; token: string; title: string; body: string; data: Record<string, string>; attempts: number; ticket_id: string | null; eligible: boolean;
        platform: string; subscription?: WebPushSubscription; binding_id?: string;
      }>('SELECT q.id,q.store_id,q.event_key,d.token,d.platform,q.title,q.body,q.data,q.attempts,q.ticket_id,'
        + (webReady ? 'w.subscription,w.binding_id,' : '')
        + `(d.active AND d.uid=q.recipient_uid AND d.store_id=q.store_id AND CASE WHEN q.category='notices' THEN ${noticeReady ? 'd.notices' : 'false'} WHEN q.category='marketing' THEN d.marketing ELSE d.booking_updates END `
        + "AND NOT EXISTS(SELECT 1 FROM tamaya.deletion_jobs j WHERE j.firebase_project_id=s.firebase_project_id AND j.uid=q.recipient_uid AND j.state='pending') "
        + "AND CASE WHEN q.audience='staff' THEN EXISTS(SELECT 1 FROM tamaya.staff st WHERE st.store_id=q.store_id AND st.uid=q.recipient_uid AND st.active) "
        + "ELSE EXISTS(SELECT 1 FROM tamaya.members m WHERE m.store_id=q.store_id AND m.uid=q.recipient_uid AND m.state='active') END) AS eligible "
        + 'FROM tamaya.push_deliveries q JOIN tamaya.push_devices d ON d.id=q.device_id JOIN tamaya.stores s ON s.id=q.store_id '
        + (webReady ? 'LEFT JOIN tamaya.web_push_subscriptions w ON w.device_id=d.id ' : '')
        + "WHERE q.state IN ('pending','leased','accepted') AND q.next_attempt_at<=$1 AND (q.lease_until IS NULL OR q.lease_until<=$1) "
        + (noticeReady ? '' : "AND q.category<>'notices' ")
        + "AND ((d.platform IN ('ios','android') AND 'expo'=ANY($4::text[])) OR (d.platform='web' AND 'web'=ANY($4::text[]))) "
        + 'AND ($3::text IS NULL OR q.store_id=$3) ORDER BY q.next_attempt_at,q.id LIMIT $2 FOR UPDATE OF q SKIP LOCKED',
        [now, count, this.options.storeId ?? null, transports.filter(value => value === 'expo' || (value === 'web' && webReady))])).rows;
      // Read lifecycle state in one indexed batch, rather than one cross-region
      // database round trip per notification. Never refresh already accepted tickets.
      const lifecycleIds = [...new Set(rows.filter(row => !row.ticket_id).map(row =>
        /^pickup-lifecycle:([0-9a-f-]{36}):/i.exec(row.event_key)?.[1]).filter((id): id is string => Boolean(id && uuid.test(id))))];
      const current = lifecycleIds.length ? (await client.query<ReservationRow>('SELECT * FROM tamaya.pickup_reservations WHERE id=ANY($1::uuid[])', [lifecycleIds])).rows : [];
      const lifecycleRows = new Map(current.map(row => [row.id, row]));
      const noticeIds = [...new Set(rows.filter(row => !row.ticket_id && row.data.type === 'notice' && uuid.test(row.data.noticeId ?? '')).map(row => row.data.noticeId))];
      const currentNotices = noticeReady && noticeIds.length ? (await client.query<{ id: string; store_id: string; version: number; last_notified_version: number }>(
        'SELECT id,store_id,version,last_notified_version FROM tamaya.notices WHERE id=ANY($1::uuid[])', [noticeIds])).rows : [];
      const noticeRows = new Map(currentNotices.map(row => [`${row.store_id}:${row.id}`, row]));
      const jobs: PushDeliveryJob[] = [];
      const claimNow = await this.clock(client);
      for (const row of rows) {
        if (!row.ticket_id && row.data.type === 'notice') {
          const notice = noticeRows.get(`${row.store_id}:${row.data.noticeId}`);
          if (!notice || row.data.noticeVersion !== String(notice.version) || notice.last_notified_version < notice.version
            || row.event_key !== `notice:${notice.id}:${notice.version}` || row.data.eventId !== row.event_key) {
            await client.query("UPDATE tamaya.push_deliveries SET state='failed',error_code='notice_changed',lease_id=NULL,lease_until=NULL,updated_at=$2 WHERE id=$1", [row.id, claimNow]);
            continue;
          }
        }
        const bookingId = /^pickup-lifecycle:([0-9a-f-]{36}):/i.exec(row.event_key)?.[1].toLowerCase();
        if (!row.ticket_id && !this.lifecyclePushEligible(lifecycleRows.get(bookingId ?? ''), row.store_id, row.event_key, claimNow)) {
          await client.query("UPDATE tamaya.push_deliveries SET state='failed',error_code='reservation_changed',lease_id=NULL,lease_until=NULL,updated_at=$2 WHERE id=$1", [row.id, claimNow]);
          continue;
        }
        if (!row.eligible) {
          await client.query("UPDATE tamaya.push_deliveries SET state='failed',error_code='recipient_inactive',lease_id=NULL,lease_until=NULL,updated_at=$2 WHERE id=$1", [row.id, now]);
          continue;
        }
        const leaseId = randomUUID();
        await client.query("UPDATE tamaya.push_deliveries SET state='leased',lease_id=$2,lease_until=$3,attempts=attempts+1,updated_at=$4 WHERE id=$1", [row.id, leaseId, new Date(now.getTime() + leaseMs), now]);
        jobs.push({ id: row.id, leaseId, token: row.token, title: row.title, body: row.body, data: row.data, attempts: row.attempts + 1, ticketId: row.ticket_id,
          ...(row.platform === 'web' ? { transport: 'web' as const, subscription: row.subscription, bindingId: row.binding_id } : {}) });
      }
      if (jobs.length) {
        // Locks remain held until COMMIT. Start the external-send lease only
        // after this batch is prepared, so a slow batch cannot return expired leases.
        const leasedAt = await this.clock(client);
        await client.query("UPDATE tamaya.push_deliveries SET lease_until=$2,updated_at=$3 WHERE id=ANY($1::uuid[]) AND state='leased'",
          [jobs.map(job => job.id), new Date(leasedAt.getTime() + leaseMs), leasedAt]);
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
  async completeWebPushJob(id: string, leaseId: string): Promise<void> {
    await this.pool.query(`UPDATE tamaya.push_deliveries q SET state='delivered',lease_id=NULL,lease_until=NULL,updated_at=clock_timestamp()
      WHERE q.id=$1 AND q.lease_id=$2 AND q.state='leased' AND EXISTS(SELECT 1 FROM tamaya.push_devices d
        JOIN tamaya.web_push_subscriptions w ON w.device_id=d.id WHERE d.id=q.device_id AND d.platform='web')`, [id, leaseId]);
  }
  async retryPushJob(id: string, leaseId: string, input: { code: string; notBefore: Date; resetTicket?: boolean }): Promise<void> {
    await this.pool.query("UPDATE tamaya.push_deliveries SET state=CASE WHEN $5 OR ticket_id IS NULL THEN 'pending' ELSE 'accepted' END,ticket_id=CASE WHEN $5 THEN NULL ELSE ticket_id END,next_attempt_at=$3,error_code=$4,lease_id=NULL,lease_until=NULL,updated_at=clock_timestamp() WHERE id=$1 AND lease_id=$2 AND state='leased'", [id, leaseId, input.notBefore, input.code.slice(0,100), input.resetTicket === true]);
  }
  async failPushJob(id: string, leaseId: string, code: string): Promise<void> {
    await this.pool.query("UPDATE tamaya.push_deliveries SET state='failed',error_code=$3,lease_id=NULL,lease_until=NULL,updated_at=clock_timestamp() WHERE id=$1 AND lease_id=$2 AND state='leased'", [id, leaseId, code.slice(0,100)]);
  }
  async disablePushDevice(token: string): Promise<void> {
    const noticeReady = await this.noticePushSchemaReady();
    await this.pool.query(`UPDATE tamaya.push_devices SET active=false,booking_updates=false,marketing=false${noticeReady ? ',notices=false' : ''},updated_at=clock_timestamp() WHERE token=$1`, [token]);
  }
}
