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

suite('PostgreSQL pickup and push transactions (real database, independent connections)', () => {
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
  it('publishes only selected products and keeps product editing restricted to active staff', async () => {
    const f = await fixture();
    const visible = await offer(f), hidden = await offer(f, false);
    expect((await db.listOffers(f.id)).map(product => product.id)).toEqual([visible.id]);
    expect((await db.listOffers(f.id, f.staff, true)).map(product => product.id).sort()).toEqual([visible.id, hidden.id].sort());
    await expect(db.saveOffer(f.id, { name: '不正な追加', description: '', priceYen: 1, published: true }, mutation(f.customer, 'customer-edit'))).rejects.toMatchObject({ statusCode: 403 });
    await membership.setStaff(f.id, f.staff.uid, 'staff', false, mutation(f.owner, 'revoke-editor'));
    await expect(db.listOffers(f.id, f.staff, true)).rejects.toMatchObject({ statusCode: 403 });
    expect((await db.listOffers(f.id)).map(product => product.id)).toEqual([visible.id]);
  });

  it('computes integer JPY on the server, snapshots the product, and rejects stale product selection', async () => {
    const f = await fixture(), product = await offer(f);
    const clientInput = { ...reservationInput(product), unitPriceYen: 1, totalAmountYen: 1, productName: '改ざんした名前' };
    const booked = await db.requestReservation(f.id, clientInput, mutation(f.customer, 'tampered-client-pricing'));
    expect(booked).toMatchObject({ productName: product.name, unitPriceYen: 350, quantity: 2, totalAmountYen: 700, status: 'requested' });
    await db.saveOffer(f.id, { ...product, expectedVersion: product.version, name: '変更後の商品', priceYen: 450 }, mutation(f.staff, 'change-price'));
    await expect(db.requestReservation(f.id, reservationInput(product), mutation(f.customer, 'stale-visible-price'))).rejects.toMatchObject({ statusCode: 409 });
    const saved = (await db.listReservations(f.id, f.customer)).find(value => value.id === booked.id);
    expect(saved).toMatchObject({ productName: product.name, unitPriceYen: 350, totalAmountYen: 700 });
    expect((await membership.getMe(f.id, f.customer)).member?.stamps).toBe(0);
  });

  it('rejects invalid prices and optimistic product edit conflicts without silently overwriting them', async () => {
    const f = await fixture(), product = await offer(f);
    for (const priceYen of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 100_000_001]) {
      await expect(db.saveOffer(f.id, { name: '不正な価格', description: '', priceYen, published: true }, mutation(f.staff, `price-${priceYen}`))).rejects.toMatchObject({ statusCode: 400 });
    }
    const changed = await db.saveOffer(f.id, { ...product, expectedVersion: product.version, description: '別画面からの正しい更新' }, mutation(f.staff, 'first-edit'));
    await expect(other.saveOffer(f.id, { ...product, expectedVersion: product.version, description: '古い画面からの上書き' }, mutation(f.staff, 'stale-edit'))).rejects.toMatchObject({ statusCode: 409 });
    const current = (await db.listOffers(f.id, f.staff, true)).find(value => value.id === product.id);
    expect(current?.description).toBe(changed.description);
    expect(current?.version).toBe(product.version + 1);
  });

  it('rejects invalid quantity and pickup dates without creating orders', async () => {
    const f = await fixture(), product = await offer(f), valid = reservationInput(product);
    for (const quantity of [0, -1, 1.5, 100, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(db.requestReservation(f.id, { ...valid, quantity }, mutation(f.customer, `quantity-${quantity}`))).rejects.toMatchObject({ statusCode: 400 });
    }
    for (const desiredPickupAt of ['not-a-date', clock.toISOString(), new Date(clock.getTime() - 1).toISOString(), new Date(clock.getTime() + 31 * 86_400_000).toISOString()]) {
      await expect(db.requestReservation(f.id, { ...valid, desiredPickupAt }, mutation(f.customer, `pickup-${desiredPickupAt}`))).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(await db.listReservations(f.id, f.customer)).toEqual([]);
  });

  it('blocks hidden products, wrong projects, unverified accounts, nonmembers and deleting members', async () => {
    const f = await fixture(), hidden = await offer(f, false), product = await offer(f);
    await expect(db.requestReservation(f.id, reservationInput(hidden), mutation(f.customer, 'hidden-product'))).rejects.toBeDefined();
    for (const actor of [
      { ...f.customer, projectId: 'another-firebase-project' },
      { ...f.customer, emailVerified: false },
      identity(`not-registered-${f.id}`, f.projectId),
    ]) {
      await expect(db.requestReservation(f.id, reservationInput(product), mutation(actor, 'invalid-member'))).rejects.toBeDefined();
    }
    await membership.requestDeletion(f.id, f.customer);
    await expect(db.requestReservation(f.id, reservationInput(product), mutation(f.customer, 'deleting-member'))).rejects.toMatchObject({ code: 'ACCOUNT_DELETING' });
    expect((await admin.query('SELECT 1 FROM tamaya.pickup_reservations WHERE store_id=$1', [f.id])).rowCount).toBe(0);
  });

  it('never reveals another customer or store order and rejects cross-store decisions', async () => {
    const f = await fixture(), elsewhere = await fixture();
    const own = await requested(f), otherStore = await requested(elsewhere);
    expect(await db.listReservations(f.id, f.secondCustomer)).toEqual([]);
    const ownList = await db.listReservations(f.id, f.customer);
    expect(ownList.map(value => value.id)).toEqual([own.id]);
    expect(ownList[0].customer).toBeNull();
    const staffList = await db.listReservations(f.id, f.staff, true);
    expect(staffList).toHaveLength(1);
    expect(staffList[0].customer).toEqual({ nickname: f.member.nickname, number: f.member.number });
    await expect(db.decideReservation(f.id, otherStore.id, { decision: 'approve', expectedVersion: otherStore.version }, mutation(f.staff, 'other-store-decision'))).rejects.toMatchObject({ statusCode: 404 });
    await expect(db.listReservations(f.id, elsewhere.staff, true)).rejects.toMatchObject({ statusCode: 401 });
  });

  it('replays concurrent identical requests once and rejects a changed payload under the same key', async () => {
    const f = await fixture(), product = await offer(f), input = reservationInput(product);
    const request = mutation(f.customer, 'one-pickup-request');
    const [first, replay] = await Promise.all([
      db.requestReservation(f.id, input, request), other.requestReservation(f.id, input, request),
    ]);
    expect(first.id).toBe(replay.id);
    expect(await db.listReservations(f.id, f.customer)).toHaveLength(1);
    await expect(other.requestReservation(f.id, { ...input, quantity: 3 }, { ...request, fingerprint: 'changed-quantity' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await db.listReservations(f.id, f.customer))[0].totalAmountYen).toBe(700);
  });

  it('serializes staff approve/reject races and confirms directly without any online payment', async () => {
    const f = await fixture(), booking = await requested(f);
    const attempts = await Promise.allSettled([
      db.decideReservation(f.id, booking.id, { decision: 'approve', expectedVersion: booking.version }, mutation(f.staff, 'race-approve')),
      other.decideReservation(f.id, booking.id, { decision: 'reject', expectedVersion: booking.version }, mutation(f.staff, 'race-reject')),
    ]);
    expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.find(result => result.status === 'rejected')).toMatchObject({ reason: { statusCode: 409 } });
    const changed = (await db.listReservations(f.id, f.staff, true))[0];
    expect(changed.version).toBe(booking.version + 1);
    expect(['approved', 'rejected']).toContain(changed.status);
    expect(changed).not.toHaveProperty('paymentExpiresAt');
    expect(changed).not.toHaveProperty('paidAt');
    expect((await admin.query('SELECT 1 FROM tamaya.pickup_checkouts WHERE reservation_id=$1', [booking.id])).rowCount).toBe(0);
  });

  it('rechecks revoked staff before replaying an approval', async () => {
    const f = await fixture(), booking = await requested(f);
    const decision = { decision: 'approve' as const, expectedVersion: booking.version };
    const request = mutation(f.staff, 'idempotent-approval');
    const first = await db.decideReservation(f.id, booking.id, decision, request);
    expect(first.status).toBe('approved');
    expect((await other.decideReservation(f.id, booking.id, decision, request)).id).toBe(first.id);
    await membership.setStaff(f.id, f.staff.uid, 'staff', false, mutation(f.owner, 'revoke-approver'));
    await expect(other.decideReservation(f.id, booking.id, decision, request)).rejects.toMatchObject({ statusCode: 403 });
  });

  it('collects an approved booking once and never awards stamps automatically', async () => {
    const f = await fixture(), booking = await approved(f);
    const attempts = await Promise.allSettled([
      db.collectReservation(f.id, booking.id, booking.version, mutation(f.staff, 'collect-a')),
      other.collectReservation(f.id, booking.id, booking.version, mutation(f.staff, 'collect-b')),
    ]);
    expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.find(result => result.status === 'rejected')).toMatchObject({ reason: { statusCode: 409 } });
    expect((await db.listReservations(f.id, f.customer))[0].status).toBe('collected');
    expect((await membership.getMe(f.id, f.customer)).member?.stamps).toBe(0);
  });

  it.each(['requested', 'rejected', 'cancelled', 'expired', 'paid', 'awaiting_payment', 'refund_required', 'refunded'])(
    'does not collect an unapproved or legacy %s booking', async status => {
      const f = await fixture(), booking = await requested(f);
      await admin.query('UPDATE tamaya.pickup_reservations SET status=$2 WHERE id=$1', [booking.id, status]);
      await expect(db.collectReservation(f.id, booking.id, booking.version, mutation(f.staff, 'cannot-collect'))).rejects.toMatchObject({ statusCode: 409 });
    },
  );

  it('normalizes required contact details independently of the member nickname and rejects invalid details', async () => {
    const f = await fixture(), product = await offer(f), input = reservationInput(product);
    const booking = await db.requestReservation(f.id, { ...input, customerName: '  架空 花子  ' }, mutation(f.customer, 'normalized-contact'));
    expect(booking).toMatchObject({ customerName: '架空 花子', customerPhone: '09012345678' });
    expect((await membership.getMe(f.id, f.customer)).member?.nickname).toBe('架空会員');
    for (const changed of [
      { customerName: '' }, { customerName: '   ' }, { customerName: 'x'.repeat(81) }, { customerName: 'a\nb' },
      { customerPhone: '' }, { customerPhone: '123' }, { customerPhone: '090-abcd-5678' },
      { customerName: undefined }, { customerPhone: undefined },
    ]) {
      await expect(db.requestReservation(f.id, { ...input, ...changed } as RequestPickupReservation, mutation(f.customer, 'invalid-contact'))).rejects.toMatchObject({ code: 'INVALID_CONTACT' });
    }
    expect(await db.listReservations(f.id, f.customer)).toHaveLength(1);
    const foreign = await db.listReservations(f.id, f.secondCustomer);
    expect(foreign).toEqual([]);
    expect(JSON.stringify(await db.listOffers(f.id))).not.toContain('09012345678');
  });

  it('expires only pending requests, without expiring an approved pickup at its arrival time', async () => {
    const f = await fixture(), approvedBooking = await approved(f), pendingBooking = await requested(f);
    clock = new Date(new Date(approvedBooking.desiredPickupAt).getTime() + 1);
    const scoped = new PostgresCommerceDatabase(admin, { now: () => clock, storeId: f.id });
    expect(await scoped.expirePendingReservations()).toBe(1);
    const bookings = await db.listReservations(f.id, f.customer);
    expect(bookings.find(row => row.id === approvedBooking.id)?.status).toBe('approved');
    expect(bookings.find(row => row.id === pendingBooking.id)?.status).toBe('expired');
    expect((await db.collectReservation(f.id, approvedBooking.id, approvedBooking.version, mutation(f.staff, 'arrival-after-time'))).status).toBe('collected');
  });

  it('sends distinct approval, refusal and collection notifications only to the booking member, once per action', async () => {
    const f = await fixture();
    for (const [actor, label] of [[f.staff, 'staff'], [f.customer, 'member'], [f.secondCustomer, 'unrelated-member']] as const) {
      await db.registerPushDevice(f.id, { installationId: randomUUID(), token: 'ExpoPushToken[' + randomUUID().replaceAll('-', '') + ']', platform: 'ios', bookingUpdates: true, marketing: false }, mutation(actor, 'register-' + label));
    }
    const booking = await requested(f);
    const approval = { decision: 'approve' as const, expectedVersion: booking.version };
    const approveRequest = mutation(f.staff, 'notify-approval-once');
    const accepted = await db.decideReservation(f.id, booking.id, approval, approveRequest);
    await other.decideReservation(f.id, booking.id, approval, approveRequest);
    const collectRequest = mutation(f.staff, 'notify-collection-once');
    await db.collectReservation(f.id, booking.id, accepted.version, collectRequest);
    await other.collectReservation(f.id, booking.id, accepted.version, collectRequest);
    const declinedBooking = await requested(f);
    const refusal = { decision: 'reject' as const, expectedVersion: declinedBooking.version };
    const rejectRequest = mutation(f.staff, 'notify-refusal-once');
    await db.decideReservation(f.id, declinedBooking.id, refusal, rejectRequest);
    await other.decideReservation(f.id, declinedBooking.id, refusal, rejectRequest);
    const rows = (await admin.query('SELECT recipient_uid,audience,category,title,body,data FROM tamaya.push_deliveries WHERE store_id=$1', [f.id])).rows;
    expect(rows).toHaveLength(5);
    const requests = rows.filter(row => row.audience === 'staff');
    expect(requests).toHaveLength(2);
    for (const row of requests) {
      expect(row.recipient_uid).toBe(f.staff.uid);
      expect(row.title).toBe('新しい取り置きのお申し込み');
      expect(row.data.eventId).toMatch(/:requested:1$/);
    }
    const customerNotices = rows.filter(row => row.audience === 'member');
    expect(customerNotices).toHaveLength(3);
    for (const row of customerNotices) expect(row.recipient_uid).toBe(f.customer.uid);
    const approvedNotice = customerNotices.find(row => row.data.eventId.includes(':approved:'));
    const rejectedNotice = customerNotices.find(row => row.data.eventId.includes(':rejected:'));
    const collectedNotice = customerNotices.find(row => row.data.eventId.includes(':collected:'));
    expect(approvedNotice).toMatchObject({ title: 'お取り置きできます', data: { reservationId: booking.id } });
    expect(approvedNotice.body).toContain('取り置きを承認しました');
    expect(approvedNotice.body).toContain('お支払いは店頭');
    expect(rejectedNotice).toMatchObject({ title: '今回はお取り置きできません', data: { reservationId: declinedBooking.id } });
    expect(rejectedNotice.body).toContain('お取り置きはお受けできません');
    expect(collectedNotice).toMatchObject({ title: 'お受け取りが完了しました', data: { reservationId: booking.id } });
    expect(collectedNotice.body).toContain('受け渡しが完了しました');
    for (const row of rows) {
      expect(row.category).toBe('booking');
      expect(row.data.type).toBe('reservation');
      expect(Object.keys(row.data).sort()).toEqual(['eventId', 'reservationId', 'storeId', 'type']);
    }
    for (const value of ['架空 太郎', '09012345678', '検証用メモ', '検証用どら焼き']) expect(JSON.stringify(rows)).not.toContain(value);
  });

  it('explains an unconfirmed request expiry to its customer and staff without expiring approved pickups', async () => {
    const f = await fixture();
    for (const [actor, label] of [[f.staff, 'staff'], [f.customer, 'member']] as const) {
      await db.registerPushDevice(f.id, { installationId: randomUUID(), token: 'ExpoPushToken[' + randomUUID().replaceAll('-', '') + ']', platform: 'ios', bookingUpdates: true, marketing: false }, mutation(actor, 'expiry-device-' + label));
    }
    const accepted = await approved(f), pending = await requested(f);
    const scoped = new PostgresCommerceDatabase(admin, { now: () => clock, storeId: f.id });
    clock = new Date(new Date(pending.desiredPickupAt).getTime() + 1);
    expect(await scoped.expirePendingReservations()).toBe(1);
    expect(await scoped.expirePendingReservations()).toBe(0);
    const rows = (await admin.query("SELECT recipient_uid,audience,title,body,data FROM tamaya.push_deliveries WHERE store_id=$1 AND data->>'eventId' LIKE '%:expired:%'", [f.id])).rows;
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.audience === 'member')).toMatchObject({ recipient_uid: f.customer.uid,
      title: 'お取り置きの受付が終了しました', data: { reservationId: pending.id } });
    expect(rows.find(row => row.audience === 'member').body).toContain('今回の依頼は確定していません');
    expect(rows.find(row => row.audience === 'staff')).toMatchObject({ recipient_uid: f.staff.uid,
      title: '未承認の取り置きが期限切れになりました', data: { reservationId: pending.id } });
    expect((await db.listReservations(f.id, f.customer)).find(row => row.id === accepted.id)?.status).toBe('approved');
  });

  it('retains contacts through 90 days and then clears both order and cached mutation receipts within the store', async () => {
    const f = await fixture(), elsewhere = await fixture();
    const booking = await approved(f), anotherStore = await approved(elsewhere);
    const scoped = new PostgresCommerceDatabase(admin, { now: () => clock, storeId: f.id });
    clock = new Date(new Date(booking.desiredPickupAt).getTime() + 90 * 86_400_000 - 1);
    expect(await scoped.purgeOldReservationContacts()).toBe(0);
    expect((await db.listReservations(f.id, f.customer))[0].customerPhone).toBe('09012345678');
    clock = new Date(clock.getTime() + 1);
    expect(await scoped.purgeOldReservationContacts()).toBe(1);
    const scrubbed = (await db.listReservations(f.id, f.customer))[0];
    expect(scrubbed).toMatchObject({ customerName: '', customerPhone: '', note: '', status: 'approved' });
    const receipts = (await admin.query("SELECT response FROM tamaya.idempotency WHERE store_id=$1 AND response->>'id'=$2", [f.id, booking.id])).rows;
    expect(receipts).toHaveLength(2);
    for (const receipt of receipts) expect(receipt.response).toMatchObject({ customerName: '', customerPhone: '', note: '' });
    expect((await db.listReservations(elsewhere.id, elsewhere.customer))[0]).toMatchObject({ id: anotherStore.id, customerPhone: '09012345678' });
    expect(await scoped.purgeOldReservationContacts()).toBe(0);
  });

  it('purges legacy cached notes even when the current order contacts were already erased', async () => {
    const f = await fixture(), booking = await approved(f);
    await admin.query("UPDATE tamaya.pickup_reservations SET customer_name='',customer_phone='',note='' WHERE id=$1", [booking.id]);
    await admin.query("UPDATE tamaya.idempotency SET response=response-'customerName'-'customerPhone' WHERE store_id=$1 AND response->>'id'=$2", [f.id, booking.id]);
    clock = new Date(new Date(booking.desiredPickupAt).getTime() + 90 * 86_400_000);
    const scoped = new PostgresCommerceDatabase(admin, { now: () => clock, storeId: f.id });
    expect(await scoped.purgeOldReservationContacts()).toBe(1);
    const receipts = (await admin.query("SELECT response FROM tamaya.idempotency WHERE store_id=$1 AND response->>'id'=$2", [f.id, booking.id])).rows;
    expect(receipts).toHaveLength(2);
    for (const receipt of receipts) expect(receipt.response).toMatchObject({ customerName: '', customerPhone: '', note: '', customer: null });
    expect(await scoped.purgeOldReservationContacts()).toBe(0);
  });

  it('scrubs existing detached legacy receipts during migration without deleting their noncontact fields', async () => {
    const f = await fixture(), booking = await approved(f);
    await admin.query('UPDATE tamaya.pickup_reservations SET member_id=NULL WHERE id=$1', [booking.id]);
    await admin.query("UPDATE tamaya.idempotency SET member_id=NULL,response=response-'customerName'-'customerPhone' WHERE store_id=$1 AND response->>'id'=$2", [f.id, booking.id]);
    const sql = await readFile(new URL('../supabase/005_pickup_contacts.sql', import.meta.url), 'utf8');
    await admin.query(sql);
    expect((await admin.query('SELECT customer_name,customer_phone,note FROM tamaya.pickup_reservations WHERE id=$1', [booking.id])).rows[0])
      .toEqual({ customer_name: '', customer_phone: '', note: '' });
    const receipts = (await admin.query("SELECT response FROM tamaya.idempotency WHERE store_id=$1 AND response->>'id'=$2", [f.id, booking.id])).rows;
    expect(receipts).toHaveLength(2);
    for (const receipt of receipts) expect(receipt.response).toMatchObject({ id: booking.id, totalAmountYen: 700, customerName: '', customerPhone: '', note: '', customer: null });
  });

  it('applies the contact migration idempotently and keeps legacy order/payment records', async () => {
    const f = await fixture(), booking = await requested(f);
    await admin.query("UPDATE tamaya.pickup_reservations SET status='paid',paid_at=$2 WHERE id=$1", [booking.id, clock]);
    const sessionId = 'legacy-' + randomUUID();
    await admin.query(`INSERT INTO tamaya.pickup_checkouts
      (id,store_id,reservation_id,provider,method,idempotency_key,lease_id,lease_until,session_id,session_url,expires_at,created_at,updated_at)
      VALUES($1,$2,$3,'legacy','card',$4,$5,$6,$7,'https://example.invalid/history',$8,$8,$8)`,
      [randomUUID(), f.id, booking.id, randomUUID(), randomUUID(), clock, sessionId, clock]);
    const sql = await readFile(new URL('../supabase/005_pickup_contacts.sql', import.meta.url), 'utf8');
    await admin.query(sql); await admin.query(sql);
    expect(await db.schemaReady()).toBe(true);
    expect((await admin.query('SELECT status,customer_phone FROM tamaya.pickup_reservations WHERE id=$1', [booking.id])).rows[0]).toMatchObject({ status: 'paid', customer_phone: '09012345678' });
    expect((await admin.query('SELECT session_id FROM tamaya.pickup_checkouts WHERE reservation_id=$1', [booking.id])).rows[0].session_id).toBe(sessionId);
  });

  it('honours marketing opt-in at enqueue and rechecks an opt-out before claiming delivery', async () => {
    const f = await fixture();
    const scoped = new PostgresCommerceDatabase(admin, { now: () => clock, storeId: f.id });
    const opted = { installationId: randomUUID(), token: 'ExpoPushToken[' + randomUUID().replaceAll('-', '') + ']', platform: 'ios' as const, bookingUpdates: true, marketing: true };
    const otherDevice = { ...opted, installationId: randomUUID(), token: 'ExpoPushToken[' + randomUUID().replaceAll('-', '') + ']', marketing: false };
    await db.registerPushDevice(f.id, opted, mutation(f.customer, 'register-opted'));
    await db.registerPushDevice(f.id, otherDevice, mutation(f.secondCustomer, 'register-unsubscribed'));
    const request = mutation(f.staff, 'announce-sale');
    const sale = await db.announceTimeSale(f.id, { title: '検証用タイムセール', body: '検証用のお知らせです。' }, request);
    expect(sale).toMatchObject({ queued: true, recipients: 1 });
    expect(await db.announceTimeSale(f.id, { title: '検証用タイムセール', body: '検証用のお知らせです。' }, request)).toEqual(sale);
    expect((await admin.query('SELECT count(*)::int AS count FROM tamaya.push_deliveries WHERE store_id=$1', [f.id])).rows[0].count).toBe(1);
    await db.registerPushDevice(f.id, { ...opted, marketing: false }, mutation(f.customer, 'opt-out'));
    expect(await scoped.claimPushJobs(100, 30)).toEqual([]);
    expect((await admin.query('SELECT state,error_code FROM tamaya.push_deliveries WHERE store_id=$1', [f.id])).rows).toEqual([{ state: 'failed', error_code: 'recipient_inactive' }]);
  });

  it('uses distinct push leases and completes a notification only after a successful receipt', async () => {
    const f = await fixture();
    const a = new PostgresCommerceDatabase(admin, { now: () => clock, storeId: f.id });
    const b = new PostgresCommerceDatabase(independent, { now: () => clock, storeId: f.id });
    await db.registerPushDevice(f.id, { installationId: randomUUID(), token: 'ExpoPushToken[' + randomUUID().replaceAll('-', '') + ']', platform: 'android', bookingUpdates: false, marketing: true }, mutation(f.customer, 'register-delivery'));
    await db.announceTimeSale(f.id, { title: '検証', body: '公開のお知らせ' }, mutation(f.staff, 'lease-announcement'));
    const [first, second] = await Promise.all([a.claimPushJobs(100, 30), b.claimPushJobs(100, 30)]);
    const jobs = [...first, ...second];
    expect(jobs).toHaveLength(1);
    const job = jobs[0];
    await a.completePushJob(job.id, randomUUID());
    await a.completePushJob(job.id, job.leaseId);
    expect((await admin.query('SELECT state FROM tamaya.push_deliveries WHERE id=$1', [job.id])).rows[0].state).toBe('leased');
    await a.markPushAccepted(job.id, job.leaseId, { ticketId: 'fake-provider-ticket', checkAfter: new Date(clock.getTime() + 30_000) });
    expect((await admin.query('SELECT state FROM tamaya.push_deliveries WHERE id=$1', [job.id])).rows[0].state).toBe('accepted');
    clock = new Date(clock.getTime() + 31_000);
    const receiptJob = (await b.claimPushJobs(100, 30))[0];
    expect(receiptJob.ticketId).toBe('fake-provider-ticket');
    await b.retryPushJob(receiptJob.id, receiptJob.leaseId, { code: 'ProviderError', notBefore: clock, resetTicket: true });
    const retried = (await a.claimPushJobs(100, 30))[0];
    expect(retried.ticketId).toBeNull();
    await a.markPushAccepted(retried.id, retried.leaseId, { ticketId: 'second-ticket', checkAfter: clock });
    const received = (await b.claimPushJobs(100, 30))[0];
    await b.completePushJob(received.id, received.leaseId);
    expect((await admin.query('SELECT state FROM tamaya.push_deliveries WHERE id=$1', [job.id])).rows[0].state).toBe('delivered');
  });

  it('binds devices to the current account and prevents another member from removing them', async () => {
    const f = await fixture();
    const device = { installationId: randomUUID(), token: 'ExpoPushToken[' + randomUUID().replaceAll('-', '') + ']', platform: 'ios' as const, bookingUpdates: true, marketing: true };
    await db.registerPushDevice(f.id, device, mutation(f.customer, 'first-account'));
    await db.unregisterPushDevice(f.id, device.installationId, mutation(f.secondCustomer, 'foreign-remove'));
    expect((await admin.query('SELECT uid FROM tamaya.push_devices WHERE token=$1', [device.token])).rows[0].uid).toBe(f.customer.uid);
    await db.registerPushDevice(f.id, device, mutation(f.secondCustomer, 'account-changed'));
    expect((await admin.query('SELECT uid FROM tamaya.push_devices WHERE token=$1', [device.token])).rows[0].uid).toBe(f.secondCustomer.uid);
    await db.unregisterPushDevice(f.id, device.installationId, mutation(f.secondCustomer, 'own-remove'));
    expect((await admin.query('SELECT 1 FROM tamaya.push_devices WHERE token=$1', [device.token])).rowCount).toBe(0);
  });

  it('stops deleted-member notifications and clears contacts from orders and detached staff receipts', async () => {
    const f = await fixture();
    const scoped = new PostgresCommerceDatabase(admin, { now: () => clock, storeId: f.id });
    await db.registerPushDevice(f.id, { installationId: randomUUID(), token: 'ExpoPushToken[' + randomUUID().replaceAll('-', '') + ']', platform: 'ios', bookingUpdates: true, marketing: true }, mutation(f.customer, 'device-before-deletion'));
    const booking = await approved(f);
    // Detached receipts from older deployments must also be scrubbed by the trigger.
    await admin.query("UPDATE tamaya.idempotency SET member_id=NULL,response=response-'customerName'-'customerPhone' WHERE store_id=$1 AND actor_uid=$2 AND response->>'id'=$3", [f.id, f.staff.uid, booking.id]);
    await membership.requestDeletion(f.id, f.customer);
    expect(await scoped.claimPushJobs(100, 30)).toEqual([]);
    const pending = (await membership.pendingDeletions(f.projectId)).find(value => value.uid === f.customer.uid);
    await membership.completeDeletion(pending!.id);
    expect((await admin.query('SELECT member_id,customer_name,customer_phone,note,status FROM tamaya.pickup_reservations WHERE id=$1', [booking.id])).rows[0])
      .toEqual({ member_id: null, customer_name: '', customer_phone: '', note: '', status: 'approved' });
    expect((await admin.query('SELECT 1 FROM tamaya.push_devices WHERE store_id=$1 AND uid=$2', [f.id, f.customer.uid])).rowCount).toBe(0);
    expect((await admin.query('SELECT 1 FROM tamaya.push_deliveries WHERE store_id=$1', [f.id])).rowCount).toBe(0);
    const receipts = (await admin.query("SELECT response FROM tamaya.idempotency WHERE store_id=$1 AND response->>'id'=$2", [f.id, booking.id])).rows;
    expect(receipts).toHaveLength(1);
    expect(receipts[0].response).toMatchObject({ customerName: '', customerPhone: '', note: '', customer: null });
    expect((await db.listReservations(f.id, f.staff, true))[0].customer).toBeNull();
  });

  it('uses the restricted server role for commerce while denying direct anonymous SQL', async () => {
    const f = await fixture();
    const runtimePool = new Pool({ connectionString: databaseUrl, options: '-c role=tamaya_api' });
    const runtime = new PostgresCommerceDatabase(runtimePool, { now: () => clock });
    try {
      expect(await runtime.schemaReady()).toBe(true);
      const product = await runtime.saveOffer(f.id, { name: '最小権限の検証', description: '', priceYen: 300, published: true }, mutation(f.staff, 'runtime-offer'));
      const booking = await runtime.requestReservation(f.id, reservationInput(product), mutation(f.customer, 'runtime-request'));
      expect(booking.totalAmountYen).toBe(600);
      const runtimeMembership = new PostgresDatabase(runtimePool, { now: () => clock });
      await runtimeMembership.requestDeletion(f.id, f.customer);
      const deletion = (await runtimeMembership.pendingDeletions(f.projectId)).find(job => job.uid === f.customer.uid)!;
      await runtimeMembership.completeDeletion(deletion.id);
      expect((await runtime.listReservations(f.id, f.staff, true))[0]).toMatchObject({ customerName: '', customerPhone: '', note: '' });
      const next = await runtime.requestReservation(f.id, reservationInput(product), mutation(f.secondCustomer, 'runtime-retention-request'));
      clock = new Date(new Date(next.desiredPickupAt).getTime() + 90 * 86_400_000);
      const scopedRuntime = new PostgresCommerceDatabase(runtimePool, { now: () => clock, storeId: f.id });
      expect(await scopedRuntime.purgeOldReservationContacts()).toBe(1);
      expect((await runtime.listReservations(f.id, f.secondCustomer))[0]).toMatchObject({ customerName: '', customerPhone: '', note: '' });
    } finally { await runtimePool.end(); }
    const client = await admin.connect();
    try {
      await client.query("DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF; END $$");
      for (const table of ['pickup_offers', 'pickup_reservations', 'pickup_checkouts', 'pickup_payment_events', 'push_devices', 'push_deliveries']) {
        await client.query('BEGIN');
        await client.query('SET LOCAL ROLE anon');
        await expect(client.query(`SELECT * FROM tamaya.${table}`)).rejects.toMatchObject({ code: '42501' });
        await client.query('ROLLBACK');
      }
    } finally { await client.query('ROLLBACK'); client.release(); }
  });
});
