import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import type { StoreInfo } from '../../shared/contracts.js';
import type { PickupOffer, PickupReservation, RequestPickupReservation } from '../../shared/commerce.js';
import { PostgresDatabase } from '../src/production/database.js';
import { PostgresCommerceDatabase } from '../src/production/commerceDatabase.js';
import type { ProductionIdentity, ProductionMutation } from '../src/production/types.js';

// These tests use only an explicitly supplied disposable PostgreSQL database.
// No Firebase, payment provider, Expo service, or production resource is called.
const databaseUrl = process.env.TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite('PostgreSQL reservation messages (real database, independent connections)', () => {
  const admin = new Pool({ connectionString: databaseUrl, max: 5 });
  const independent = new Pool({ connectionString: databaseUrl, max: 4 });
  let clock = new Date('2026-12-07T03:00:00.000Z');
  const membership = new PostgresDatabase(admin, { now: () => clock });
  const db = new PostgresCommerceDatabase(admin, { now: () => clock });
  const other = new PostgresCommerceDatabase(independent, { now: () => clock });
  beforeAll(async () => { await membership.migrate(); }, 30_000);
  afterAll(async () => { await admin.end(); await independent.end(); });

  const mutation = (actor: ProductionIdentity, fingerprint: string, key = randomUUID()): ProductionMutation => ({ actor, fingerprint, idempotencyKey: key });
  const identity = (uid: string, projectId: string): ProductionIdentity => ({ uid, projectId, emailVerified: true, authTime: clock.getTime() / 1000 });
  async function fixture() {
    clock = new Date('2026-12-07T03:00:00.000Z');
    const id = `commerce-${randomUUID().slice(0, 12)}`;
    const projectId = `demo-${id}`;
    const store: StoreInfo = {
      id, name: '架空の取り置き検証店', area: '検証用', address: null, phone: null, hours: null, informationSource: null,
      products: [{ id: 'test', name: '検証用商品' }], operator: { name: '検証用', phone: '000', email: null },
      reward: { version: 'test-only-1', stampsRequired: 5, validityDays: 90, dailyLimit: 1, timeZone: 'Asia/Tokyo', minimumPurchaseYen: 500, redemptionMinimumPurchaseYen: 0,
        benefit: { kind: 'item', label: '検証用特典' }, eligibleProducts: ['検証用商品'], combinationRule: '検証用', operationsEnabled: true },
      legal: { termsVersion: 'test-terms-1', privacyVersion: 'test-privacy-1', termsText: 'テスト', privacyText: 'テスト', supportText: 'テスト', privacyUrl: null, supportUrl: null },
    };
    const owner = identity(`owner-${id}`, projectId);
    const staff = identity(`staff-${id}`, projectId);
    const customer = identity(`customer-${id}`, projectId);
    const secondCustomer = identity(`second-${id}`, projectId);
    const input = { nickname: '架空会員', acceptedTermsVersion: store.legal.termsVersion, acceptedPrivacyVersion: store.legal.privacyVersion };
    await membership.upsertStore(store, projectId);
    await membership.bootstrapOwner(id, owner.uid);
    await membership.register(id, staff, { ...input, nickname: '架空スタッフ' });
    await membership.setStaff(id, staff.uid, 'staff', true, mutation(owner, 'fixture-staff'));
    const member = await membership.register(id, customer, input);
    await membership.register(id, secondCustomer, { ...input, nickname: '別の架空会員' });
    return { id, projectId, store, owner, staff, customer, secondCustomer, member, input };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  async function offer(f: Fixture, published = true): Promise<PickupOffer> {
    return db.saveOffer(f.id, { name: '検証用どら焼き', description: '検証用・税込価格', priceYen: 350, published }, mutation(f.staff, 'create-offer'));
  }
  function reservationInput(product: PickupOffer): RequestPickupReservation {
    return { offerId: product.id, expectedOfferVersion: product.version, quantity: 2, desiredPickupAt: new Date(clock.getTime() + 2 * 3_600_000).toISOString(), note: '検証用メモ', customerName: '架空 太郎', customerPhone: '０９０－１２３４－５６７８' };
  }
  async function requested(f: Fixture) {
    const product = await offer(f);
    return db.requestReservation(f.id, reservationInput(product), mutation(f.customer, 'request-pickup'));
  }
  async function approved(f: Fixture) {
    const reservation = await requested(f);
    return db.decideReservation(f.id, reservation.id, { decision: 'approve', expectedVersion: reservation.version }, mutation(f.staff, 'approve-pickup'));
  }
  it('exchanges customer/staff messages while leaving business status/version and stamps unchanged', async () => {
    const f = await fixture(), booking = await requested(f);
    clock = new Date(clock.getTime() + 1000);
    const customer = await db.sendReservationMessage(f.id, booking.id, '  受け取りを少し遅らせたいです。\nよろしくお願いします。  ', mutation(f.customer, 'customer-message'));
    const staff = await db.sendReservationMessage(f.id, booking.id, 'ご連絡ありがとうございます。', mutation(f.staff, 'staff-message'), true);
    expect(customer).toMatchObject({ reservationId: booking.id, sequence: 1, senderRole: 'customer', text: '受け取りを少し遅らせたいです。\nよろしくお願いします。' });
    expect(staff).toMatchObject({ sequence: 2, senderRole: 'staff' });
    expect(customer).not.toHaveProperty('senderUid');
    expect(customer).not.toHaveProperty('sender_uid');
    const page = await db.listReservationMessages(f.id, booking.id, f.customer);
    expect(page).toEqual({ messages: [customer, staff], nextCursor: null, canSend: true });
    expect(await db.listReservationMessages(f.id, booking.id, f.staff, true)).toEqual(page);
    const current = (await db.listReservations(f.id, f.customer))[0];
    expect(current).toMatchObject({ status: booking.status, version: booking.version, desiredPickupAt: booking.desiredPickupAt });
    expect(current.updatedAt).toBe(clock.toISOString());
    expect((await membership.getMe(f.id, f.customer)).member?.stamps).toBe(0);
  });

  it.each(['requested', 'approved', 'rejected', 'collected', 'cancelled', 'expired'])(
    'allows follow-up on a %s booking within its retention window', async status => {
      const f = await fixture(), booking = await requested(f);
      await admin.query('UPDATE tamaya.pickup_reservations SET status=$2 WHERE id=$1', [booking.id, status]);
      expect((await db.sendReservationMessage(f.id, booking.id, 'ご相談です。', mutation(f.customer, 'follow-up'))).sequence).toBe(1);
      expect((await db.listReservationMessages(f.id, booking.id, f.customer)).canSend).toBe(true);
      expect((await db.listReservations(f.id, f.customer))[0].status).toBe(status);
    },
  );

  it('never exposes or appends to a different member or store conversation', async () => {
    const f = await fixture(), elsewhere = await fixture(), booking = await requested(f), foreignBooking = await requested(elsewhere);
    await db.sendReservationMessage(f.id, booking.id, 'この予約だけの内容', mutation(f.customer, 'private-message'));
    for (const work of [
      () => db.listReservationMessages(f.id, booking.id, f.secondCustomer),
      () => db.sendReservationMessage(f.id, booking.id, '不正な追加', mutation(f.secondCustomer, 'foreign-owner')),
      () => db.listReservationMessages(f.id, foreignBooking.id, f.staff, true),
      () => db.sendReservationMessage(f.id, foreignBooking.id, '不正な追加', mutation(f.staff, 'foreign-store'), true),
    ]) await expect(work()).rejects.toMatchObject({ statusCode: 404 });
    await expect(db.listReservationMessages(f.id, booking.id, elsewhere.customer)).rejects.toMatchObject({ statusCode: 401 });
    await expect(db.listReservationMessages(f.id, booking.id, f.secondCustomer, true)).rejects.toMatchObject({ statusCode: 403 });
    await expect(db.sendReservationMessage(f.id, booking.id, '不正な店舗送信', mutation(f.customer, 'pretend-staff'), true)).rejects.toMatchObject({ statusCode: 403 });
    expect((await db.listReservationMessages(f.id, booking.id, f.customer)).messages).toHaveLength(1);
  });

  it('requires verified, active identities and hides a pending-deletion owner from staff', async () => {
    const f = await fixture(), booking = await requested(f);
    await db.sendReservationMessage(f.id, booking.id, '退会前の内容', mutation(f.customer, 'before-deletion'));
    for (const actor of [{ ...f.customer, emailVerified: false }, identity('missing-member', f.projectId)]) {
      await expect(db.listReservationMessages(f.id, booking.id, actor)).rejects.toBeDefined();
      await expect(db.sendReservationMessage(f.id, booking.id, '追加不可', mutation(actor, 'inactive'))).rejects.toBeDefined();
    }
    await membership.requestDeletion(f.id, f.customer);
    await expect(db.listReservationMessages(f.id, booking.id, f.customer)).rejects.toMatchObject({ code: 'ACCOUNT_DELETING' });
    await expect(db.listReservationMessages(f.id, booking.id, f.staff, true)).rejects.toMatchObject({ statusCode: 404 });
    await expect(db.sendReservationMessage(f.id, booking.id, '追加不可', mutation(f.staff, 'deleted-recipient'), true)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('rechecks current staff permissions before reading or replaying a sent message', async () => {
    const f = await fixture(), booking = await requested(f), request = mutation(f.staff, 'staff-reply');
    await db.sendReservationMessage(f.id, booking.id, '店舗の回答', request, true);
    await membership.setStaff(f.id, f.staff.uid, 'staff', false, mutation(f.owner, 'revoke-chat-staff'));
    await expect(db.listReservationMessages(f.id, booking.id, f.staff, true)).rejects.toMatchObject({ statusCode: 403 });
    await expect(db.sendReservationMessage(f.id, booking.id, '店舗の回答', request, true)).rejects.toMatchObject({ statusCode: 403 });
  });

  it('allocates stable consecutive sequences across concurrent independent connections', async () => {
    const f = await fixture(), booking = await requested(f);
    const sent = await Promise.all(Array.from({ length: 12 }, (_, index) => {
      const repository = index % 2 ? db : other;
      const actor = index % 2 ? f.customer : f.staff;
      return repository.sendReservationMessage(f.id, booking.id, `連絡${index}`, mutation(actor, 'concurrent-' + index), index % 2 === 0);
    }));
    expect(new Set(sent.map(message => message.id)).size).toBe(12);
    expect(sent.map(message => message.sequence).sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
    expect((await db.listReservationMessages(f.id, booking.id, f.customer)).messages.map(message => message.sequence)).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
  });

  it('replays one message once, caches only its reference, and rejects a changed replay', async () => {
    const f = await fixture(), booking = await requested(f), request = mutation(f.customer, 'one-chat-operation');
    const text = '本文は応答キャッシュには保存しません。';
    const [first, replay] = await Promise.all([
      db.sendReservationMessage(f.id, booking.id, text, request), other.sendReservationMessage(f.id, booking.id, text, request),
    ]);
    expect(first).toEqual(replay);
    expect((await db.listReservationMessages(f.id, booking.id, f.customer)).messages).toHaveLength(1);
    const receipt = (await admin.query('SELECT response FROM tamaya.idempotency WHERE store_id=$1 AND actor_uid=$2 AND key=$3', [f.id, f.customer.uid, request.idempotencyKey])).rows[0].response;
    expect(receipt).toEqual({ kind: 'pickup_message', reservationId: booking.id, messageId: first.id });
    expect(JSON.stringify(receipt)).not.toContain(text);
    await expect(db.sendReservationMessage(f.id, booking.id, '変更後', { ...request, fingerprint: 'changed-chat-body' })).rejects.toMatchObject({ statusCode: 409 });
  });

  it('enforces a per-actor rolling send limit across bookings without penalizing an idempotent retry', async () => {
    const f = await fixture(), a = await requested(f), b = await requested(f);
    const firstRequest = mutation(f.customer, 'rate-first');
    const first = await db.sendReservationMessage(f.id, a.id, '最初の連絡', firstRequest);
    for (let index = 1; index < 30; index++) await db.sendReservationMessage(f.id, index % 2 ? a.id : b.id, '連絡' + index, mutation(f.customer, 'rate-' + index));
    await expect(other.sendReservationMessage(f.id, b.id, '上限後', mutation(f.customer, 'rate-over'))).rejects.toMatchObject({ code: 'CHAT_RATE_LIMITED', statusCode: 429 });
    expect((await other.sendReservationMessage(f.id, a.id, '最初の連絡', firstRequest)).id).toBe(first.id);
    clock = new Date(clock.getTime() + 60_001);
    await expect(db.sendReservationMessage(f.id, b.id, '時間経過後', mutation(f.customer, 'rate-after'))).resolves.toHaveProperty('text', '時間経過後');
  });

  it('validates blank, oversized and NUL-containing text at the database boundary', async () => {
    const f = await fixture(), booking = await requested(f);
    for (const text of ['', '  \n\t  ', 'x'.repeat(1001), 'a\0b']) {
      await expect(db.sendReservationMessage(f.id, booking.id, text, mutation(f.customer, 'invalid-chat'))).rejects.toMatchObject({ statusCode: 400 });
    }
    expect((await db.sendReservationMessage(f.id, booking.id, '<script>表示は文字列です</script>', mutation(f.customer, 'plain-text'))).text).toBe('<script>表示は文字列です</script>');
    await expect(db.sendReservationMessage(f.id, booking.id, '識別できない操作', { ...mutation(f.customer, 'missing-key'), idempotencyKey: '' })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('pages through the latest 50 in ascending order and rejects another booking cursor', async () => {
    const f = await fixture(), booking = await requested(f), second = await requested(f);
    for (let index = 0; index < 105; index++) {
      if (index && index % 30 === 0) clock = new Date(clock.getTime() + 60_001);
      await db.sendReservationMessage(f.id, booking.id, '履歴' + index, mutation(f.customer, 'page-' + index));
    }
    const latest = await db.listReservationMessages(f.id, booking.id, f.customer);
    expect(latest.messages.map(message => message.sequence)).toEqual(Array.from({ length: 50 }, (_, index) => index + 56));
    expect(latest.nextCursor).toBe(latest.messages[0].id);
    const older = await db.listReservationMessages(f.id, booking.id, f.customer, false, latest.nextCursor!);
    expect(older.messages.map(message => message.sequence)).toEqual(Array.from({ length: 50 }, (_, index) => index + 6));
    const oldest = await db.listReservationMessages(f.id, booking.id, f.customer, false, older.nextCursor!);
    expect(oldest.messages.map(message => message.sequence)).toEqual([1, 2, 3, 4, 5]);
    expect(oldest.nextCursor).toBeNull();
    const foreign = await db.sendReservationMessage(f.id, second.id, '他の予約の履歴', mutation(f.customer, 'another-booking'));
    for (const cursor of [foreign.id, randomUUID(), 'invalid-cursor']) {
      await expect(db.listReservationMessages(f.id, booking.id, f.customer, false, cursor)).rejects.toMatchObject({ code: 'INVALID_CHAT_CURSOR' });
    }
  });

  it('distinguishes messages from the store and customer without exposing text or notifying the sender', async () => {
    const f = await fixture(), booking = await requested(f);
    await membership.setStaff(f.id, f.customer.uid, 'staff', true, mutation(f.owner, 'customer-also-staff'));
    for (const [actor, name] of [[f.customer, 'customer'], [f.staff, 'staff']] as const) {
      await db.registerPushDevice(f.id, { installationId: randomUUID(), token: 'ExpoPushToken[' + randomUUID().replaceAll('-', '') + ']', platform: 'ios', bookingUpdates: true, marketing: false }, mutation(actor, 'chat-device-' + name));
    }
    const firstRequest = mutation(f.customer, 'notify-chat-customer');
    const first = await db.sendReservationMessage(f.id, booking.id, '公開したくない連絡09012345678', firstRequest);
    await db.sendReservationMessage(f.id, booking.id, '公開したくない連絡09012345678', firstRequest);
    const reply = await db.sendReservationMessage(f.id, booking.id, '店舗の非公開回答', mutation(f.staff, 'notify-chat-staff'), true);
    await db.sendReservationMessage(f.id, booking.id, '自分宛には通知不要', mutation(f.customer, 'notify-own-staff'), true);
    const queued = (await admin.query('SELECT recipient_uid,audience,title,body,data FROM tamaya.push_deliveries WHERE store_id=$1 ORDER BY event_key', [f.id])).rows;
    expect(queued).toHaveLength(2);
    expect(queued.map(row => row.recipient_uid).sort()).toEqual([f.customer.uid, f.staff.uid].sort());
    expect(new Set(queued.map(row => row.data.eventId))).toEqual(new Set(['message:' + first.id, 'message:' + reply.id]));
    for (const row of queued) {
      expect(row.data).toMatchObject({ type: 'reservation', storeId: f.id, reservationId: booking.id });
      expect(row.title).toBe(row.audience === 'staff' ? 'お客様からメッセージが届きました' : 'お店からメッセージが届きました');
      expect(row.body).toBe('お取り置きについての新着メッセージがあります。アプリのチャットをご確認ください。');
    }
    for (const sensitive of ['公開したくない', '店舗の非公開回答', '09012345678', '架空 太郎']) expect(JSON.stringify(queued)).not.toContain(sensitive);
  });

  it('resurfaces an older thread on new activity without changing its pickup date or version', async () => {
    const f = await fixture(), older = await requested(f);
    clock = new Date(clock.getTime() + 1000);
    const newer = await requested(f);
    expect((await db.listReservations(f.id, f.staff, true))[0].id).toBe(newer.id);
    clock = new Date(clock.getTime() + 1000);
    await db.sendReservationMessage(f.id, older.id, '確認のご連絡', mutation(f.customer, 'resurface-thread'));
    const list = await db.listReservations(f.id, f.staff, true);
    expect(list[0]).toMatchObject({ id: older.id, version: older.version, desiredPickupAt: older.desiredPickupAt, status: older.status });
  });

  it('closes reads and sends at 90 days and erases thread plus raw legacy DTO receipts within its store', async () => {
    const f = await fixture(), elsewhere = await fixture(), booking = await requested(f), foreign = await requested(elsewhere);
    const message = await db.sendReservationMessage(f.id, booking.id, '期限後に消す本文', mutation(f.customer, 'retention-message'));
    await db.sendReservationMessage(elsewhere.id, foreign.id, '別店舗の本文', mutation(elsewhere.customer, 'retention-other-store'));
    await admin.query('INSERT INTO tamaya.idempotency(store_id,actor_uid,key,fingerprint,response,created_at) VALUES($1,$2,$3,$4,$5,$6)',
      [f.id, f.staff.uid, randomUUID(), 'legacy-message-dto', JSON.stringify(message), clock]);
    const scoped = new PostgresCommerceDatabase(admin, { now: () => clock, storeId: f.id });
    clock = new Date(new Date(booking.desiredPickupAt).getTime() + 90 * 86_400_000 - 1);
    expect((await db.listReservationMessages(f.id, booking.id, f.customer)).messages).toHaveLength(1);
    expect(await scoped.purgeExpiredReservationMessages()).toBe(0);
    clock = new Date(clock.getTime() + 1);
    expect(await db.listReservationMessages(f.id, booking.id, f.customer)).toEqual({ messages: [], nextCursor: null, canSend: false });
    await expect(db.sendReservationMessage(f.id, booking.id, '期限後', mutation(f.customer, 'retention-late'))).rejects.toMatchObject({ code: 'CHAT_CLOSED', statusCode: 409 });
    expect(await scoped.purgeExpiredReservationMessages()).toBe(1);
    expect((await admin.query('SELECT 1 FROM tamaya.pickup_messages WHERE reservation_id=$1', [booking.id])).rowCount).toBe(0);
    expect((await admin.query("SELECT 1 FROM tamaya.idempotency WHERE store_id=$1 AND response->>'reservationId'=$2", [f.id, booking.id])).rowCount).toBe(0);
    expect((await admin.query('SELECT 1 FROM tamaya.pickup_messages WHERE reservation_id=$1', [foreign.id])).rowCount).toBe(1);
    expect((await admin.query('SELECT 1 FROM tamaya.pickup_reservations WHERE id=$1', [booking.id])).rowCount).toBe(1);
  });

  it('deletes the entire thread and detached raw message receipts when its customer withdraws', async () => {
    const f = await fixture(), booking = await requested(f);
    const customer = await db.sendReservationMessage(f.id, booking.id, '退会前の相談', mutation(f.customer, 'erase-customer-message'));
    const staff = await db.sendReservationMessage(f.id, booking.id, '退会前の回答', mutation(f.staff, 'erase-staff-message'), true);
    await admin.query('INSERT INTO tamaya.idempotency(store_id,actor_uid,key,fingerprint,response,created_at) VALUES($1,$2,$3,$4,$5,$6)',
      [f.id, f.staff.uid, randomUUID(), 'legacy-delete-message', JSON.stringify(staff), clock]);
    await membership.requestDeletion(f.id, f.customer);
    const job = (await membership.pendingDeletions(f.projectId)).find(value => value.uid === f.customer.uid)!;
    await membership.completeDeletion(job.id);
    expect((await admin.query('SELECT 1 FROM tamaya.pickup_messages WHERE id=ANY($1::uuid[])', [[customer.id, staff.id]])).rowCount).toBe(0);
    expect((await admin.query("SELECT 1 FROM tamaya.idempotency WHERE store_id=$1 AND response->>'reservationId'=$2", [f.id, booking.id])).rowCount).toBe(0);
    expect((await admin.query('SELECT member_id FROM tamaya.pickup_reservations WHERE id=$1', [booking.id])).rows[0].member_id).toBeNull();
    await expect(db.listReservationMessages(f.id, booking.id, f.staff, true)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('anonymizes a former staff sender while retaining the customer-owned thread', async () => {
    const f = await fixture(), booking = await requested(f);
    const reply = await db.sendReservationMessage(f.id, booking.id, '店舗からの回答を保持', mutation(f.staff, 'staff-history'), true);
    await membership.setStaff(f.id, f.staff.uid, 'staff', false, mutation(f.owner, 'deactivate-chat-sender'));
    await membership.requestDeletion(f.id, f.staff);
    const job = (await membership.pendingDeletions(f.projectId)).find(value => value.uid === f.staff.uid)!;
    await membership.completeDeletion(job.id);
    expect((await db.listReservationMessages(f.id, booking.id, f.customer)).messages).toEqual([reply]);
    expect((await admin.query('SELECT sender_uid FROM tamaya.pickup_messages WHERE id=$1', [reply.id])).rows[0].sender_uid).toBe('withdrawn:' + reply.id);
  });

  it('also anonymizes a former owner who never had a customer membership', async () => {
    const f = await fixture(), booking = await requested(f);
    expect((await admin.query('SELECT 1 FROM tamaya.members WHERE store_id=$1 AND uid=$2', [f.id, f.owner.uid])).rowCount).toBe(0);
    const reply = await db.sendReservationMessage(f.id, booking.id, '会員情報のない旧オーナーの回答', mutation(f.owner, 'owner-history'), true);
    await membership.setStaff(f.id, f.staff.uid, 'owner', true, mutation(f.owner, 'add-next-owner'));
    await membership.setStaff(f.id, f.owner.uid, 'owner', false, mutation(f.staff, 'deactivate-old-owner'));
    await membership.requestDeletion(f.id, f.owner);
    const job = (await membership.pendingDeletions(f.projectId)).find(value => value.uid === f.owner.uid)!;
    await membership.completeDeletion(job.id);
    expect((await db.listReservationMessages(f.id, booking.id, f.customer)).messages).toEqual([reply]);
    expect((await admin.query('SELECT sender_uid FROM tamaya.pickup_messages WHERE id=$1', [reply.id])).rows[0].sender_uid).toBe('withdrawn:' + reply.id);
  });

  it('works under the restricted runtime role and denies direct anonymous message SQL', async () => {
    const f = await fixture(), booking = await requested(f);
    const pool = new Pool({ connectionString: databaseUrl, options: '-c role=tamaya_api' });
    const runtime = new PostgresCommerceDatabase(pool, { now: () => clock, storeId: f.id });
    try {
      expect(await runtime.chatSchemaReady()).toBe(true);
      const sent = await runtime.sendReservationMessage(f.id, booking.id, '最小権限での連絡', mutation(f.customer, 'runtime-chat'));
      expect((await runtime.listReservationMessages(f.id, booking.id, f.staff, true)).messages).toEqual([sent]);
      clock = new Date(new Date(booking.desiredPickupAt).getTime() + 90 * 86_400_000);
      expect(await runtime.purgeExpiredReservationMessages()).toBe(1);
    } finally { await pool.end(); }
    const client = await admin.connect();
    try {
      await client.query("DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF; END $$");
      await client.query('BEGIN'); await client.query('SET LOCAL ROLE anon');
      await expect(client.query('SELECT * FROM tamaya.pickup_messages')).rejects.toMatchObject({ code: '42501' });
    } finally { await client.query('ROLLBACK'); client.release(); }
  });

  it('treats missing migration 006 separately from the working pickup schema', async () => {
    const f = await fixture(), product = await offer(f);
    const client = await admin.connect();
    try {
      await client.query('BEGIN'); await client.query('DELETE FROM tamaya.schema_migrations WHERE version=6');
      const legacy = new PostgresCommerceDatabase({ query: client.query.bind(client) } as unknown as Pool);
      expect(await legacy.schemaReady()).toBe(true);
      expect(await legacy.chatSchemaReady()).toBe(false);
      expect((await legacy.listOffers(f.id)).map(item => item.id)).toEqual([product.id]);
      expect(await legacy.purgeExpiredReservationMessages()).toBe(0);
    } finally { await client.query('ROLLBACK'); client.release(); }
    expect(await db.chatSchemaReady()).toBe(true);
  });

  it('reapplies migration 006 safely and preserves live conversations', async () => {
    const f = await fixture(), booking = await requested(f);
    const sent = await db.sendReservationMessage(f.id, booking.id, '移行再実行後も保持する本文', mutation(f.customer, 'migration-live-chat'));
    const sql = await readFile(new URL('../supabase/006_pickup_messages.sql', import.meta.url), 'utf8');
    await admin.query(sql); await admin.query(sql);
    expect((await db.listReservationMessages(f.id, booking.id, f.customer)).messages).toEqual([sent]);
  });
});
