import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import type { StoreInfo } from '../../shared/contracts.js';
import type { PickupOffer, PickupReservation, RequestPickupReservation } from '../../shared/commerce.js';
import { PostgresDatabase } from '../src/production/database.js';
import { PostgresCommerceDatabase } from '../src/production/commerceDatabase.js';
import type { ProductionIdentity, ProductionMutation } from '../src/production/types.js';
import type { VerifiedPaymentEvent } from '../src/production/paymentGateway.js';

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
    return { offerId: product.id, expectedOfferVersion: product.version, quantity: 2, desiredPickupAt: new Date(clock.getTime() + 2 * 3_600_000).toISOString(), note: '検証用メモ' };
  }
  async function requested(f: Fixture) {
    const product = await offer(f);
    return db.requestReservation(f.id, reservationInput(product), mutation(f.customer, 'request-pickup'));
  }
  async function approved(f: Fixture) {
    const reservation = await requested(f);
    return db.decideReservation(f.id, reservation.id, { decision: 'approve', expectedVersion: reservation.version }, mutation(f.staff, 'approve-pickup'));
  }
  async function savedPaymentSession(f: Fixture, booking: PickupReservation): Promise<VerifiedPaymentEvent> {
    const sessionId = `test-session-${randomUUID()}`;
    // Seed the server's persisted checkout result, not a browser return URL or
    // an arbitrary client claim. Gateway signature tests live in its own suite.
    await admin.query(`INSERT INTO tamaya.pickup_checkouts
      (id,store_id,reservation_id,provider,method,idempotency_key,lease_id,lease_until,session_id,session_url,expires_at,created_at,updated_at)
      VALUES($1,$2,$3,'test_gateway','card',$4,$5,$6,$7,'https://checkout.example.invalid/test',$8,$9,$9)`,
    [randomUUID(), f.id, booking.id, randomUUID(), randomUUID(), new Date(clock.getTime() + 60_000), sessionId, booking.paymentExpiresAt, clock]);
    return { provider: 'test_gateway', eventId: `test-event-${randomUUID()}`, reservationId: booking.id, storeId: f.id, sessionId,
      status: 'paid', amountYen: booking.totalAmountYen, currency: 'JPY', occurredAt: clock.toISOString() };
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

  it('serializes staff approve/reject races and does not allow unpaid collection', async () => {
    const f = await fixture(), booking = await requested(f);
    const attempts = await Promise.allSettled([
      db.decideReservation(f.id, booking.id, { decision: 'approve', expectedVersion: booking.version }, mutation(f.staff, 'race-approve')),
      other.decideReservation(f.id, booking.id, { decision: 'reject', expectedVersion: booking.version }, mutation(f.staff, 'race-reject')),
    ]);
    expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.find(result => result.status === 'rejected')).toMatchObject({ reason: { statusCode: 409 } });
    const changed = (await db.listReservations(f.id, f.staff, true))[0];
    expect(changed.version).toBe(booking.version + 1);
    expect(['awaiting_payment', 'rejected']).toContain(changed.status);
    await expect(db.collectReservation(f.id, booking.id, changed.version, mutation(f.staff, 'unpaid-collection'))).rejects.toMatchObject({ statusCode: 409 });
  });

  it('rechecks revoked staff before replaying an approval and limits the payment window', async () => {
    const f = await fixture(), booking = await requested(f);
    const decision = { decision: 'approve' as const, expectedVersion: booking.version };
    const request = mutation(f.staff, 'idempotent-approval');
    const first = await db.decideReservation(f.id, booking.id, decision, request);
    expect(first.status).toBe('awaiting_payment');
    expect(first.paymentExpiresAt).toBe(new Date(clock.getTime() + 30 * 60_000).toISOString());
    expect((await other.decideReservation(f.id, booking.id, decision, request)).id).toBe(first.id);
    await membership.setStaff(f.id, f.staff.uid, 'staff', false, mutation(f.owner, 'revoke-approver'));
    await expect(other.decideReservation(f.id, booking.id, decision, request)).rejects.toMatchObject({ statusCode: 403 });
  });

  it('never leaves a payment link valid beyond the requested pickup time', async () => {
    const f = await fixture(), product = await offer(f);
    const desiredPickupAt = new Date(clock.getTime() + 5 * 60_000).toISOString();
    const booking = await db.requestReservation(f.id, { ...reservationInput(product), desiredPickupAt }, mutation(f.customer, 'near-pickup-request'));
    const result = await db.decideReservation(f.id, booking.id, { decision: 'approve', expectedVersion: booking.version }, mutation(f.staff, 'near-pickup-approve'));
    expect(result.paymentExpiresAt).toBe(desiredPickupAt);
  });

  it('requires a saved matching provider, session, store, integer JPY amount and currency before marking paid', async () => {
    const f = await fixture(), booking = await approved(f), event = await savedPaymentSession(f, booking);
    const elsewhere = await fixture();
    for (const changed of [
      { amountYen: event.amountYen - 1 },
      { sessionId: 'a-different-provider-session' },
      { provider: 'another_gateway' },
      { currency: 'USD' as 'JPY' },
      { storeId: elsewhere.id },
      { reservationId: randomUUID() },
    ]) {
      await expect(db.applyPaymentEvent({ ...event, ...changed, eventId: `bad-${randomUUID()}` })).rejects.toBeDefined();
      expect((await db.listReservations(f.id, f.customer))[0].status).toBe('awaiting_payment');
    }
    expect((await admin.query('SELECT 1 FROM tamaya.pickup_payment_events WHERE store_id=$1', [f.id])).rowCount).toBe(0);
    await db.applyPaymentEvent(event);
    expect((await db.listReservations(f.id, f.customer))[0]).toMatchObject({ status: 'paid', totalAmountYen: 700, paidAt: event.occurredAt });
  });

  it('processes a verified payment once across concurrent workers, rejects changed event replay, and collects once', async () => {
    const f = await fixture(), booking = await approved(f), event = await savedPaymentSession(f, booking);
    await Promise.all([db.applyPaymentEvent(event), other.applyPaymentEvent(event)]);
    expect((await admin.query('SELECT 1 FROM tamaya.pickup_payment_events WHERE provider=$1 AND event_id=$2', [event.provider, event.eventId])).rowCount).toBe(1);
    await expect(other.applyPaymentEvent({ ...event, amountYen: event.amountYen + 1 })).rejects.toMatchObject({ statusCode: 409 });
    const paid = (await db.listReservations(f.id, f.staff, true))[0];
    expect(paid.status).toBe('paid');
    const attempts = await Promise.allSettled([
      db.collectReservation(f.id, paid.id, paid.version, mutation(f.staff, 'collect-a')),
      other.collectReservation(f.id, paid.id, paid.version, mutation(f.staff, 'collect-b')),
    ]);
    expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.find(result => result.status === 'rejected')).toMatchObject({ reason: { statusCode: 409 } });
    expect((await db.listReservations(f.id, f.customer))[0].status).toBe('collected');
    expect((await membership.getMe(f.id, f.customer)).member?.stamps).toBe(0);
  });

  it('records a late verified charge as refund required instead of confirming an expired pickup', async () => {
    const f = await fixture(), booking = await approved(f), event = await savedPaymentSession(f, booking);
    clock = new Date(new Date(booking.paymentExpiresAt!).getTime() + 1);
    await db.applyPaymentEvent({ ...event, occurredAt: clock.toISOString() });
    const late = (await db.listReservations(f.id, f.staff, true))[0];
    expect(late.status).toBe('refund_required');
    await expect(db.collectReservation(f.id, late.id, late.version, mutation(f.staff, 'cannot-collect-late'))).rejects.toMatchObject({ statusCode: 409 });
    await db.applyPaymentEvent({ ...event, eventId: `refund-${randomUUID()}`, status: 'refunded', occurredAt: clock.toISOString() });
    expect((await db.listReservations(f.id, f.customer))[0].status).toBe('refunded');
  });

  it('does not accept a paid event for an order that never received shop approval or a saved checkout', async () => {
    const f = await fixture(), booking = await requested(f);
    const event: VerifiedPaymentEvent = { provider: 'test_gateway', eventId: `unapproved-${randomUUID()}`, reservationId: booking.id,
      storeId: f.id, sessionId: 'client-invented-session', status: 'paid', amountYen: booking.totalAmountYen, currency: 'JPY', occurredAt: clock.toISOString() };
    await expect(db.applyPaymentEvent(event)).rejects.toBeDefined();
    expect((await db.listReservations(f.id, f.customer))[0].status).toBe('requested');
  });

  it('creates only one checkout opportunity across retries and payment methods', async () => {
    const f = await fixture(), booking = await approved(f);
    await expect(db.prepareCheckout(f.id, booking.id, 'card', mutation(f.secondCustomer, 'foreign-checkout'), 'test_gateway')).rejects.toMatchObject({ statusCode: 404 });
    const plan = await db.prepareCheckout(f.id, booking.id, 'card', mutation(f.customer, 'start-checkout'), 'test_gateway');
    if ('existing' in plan) throw new Error('Expected first checkout plan');
    await expect(other.prepareCheckout(f.id, booking.id, 'card', mutation(f.customer, 'parallel-checkout'), 'test_gateway')).rejects.toMatchObject({ statusCode: 409 });
    await expect(other.prepareCheckout(f.id, booking.id, 'paypay', mutation(f.customer, 'other-method'), 'test_gateway')).rejects.toMatchObject({ statusCode: 409 });
    const session = { id: 'session-' + randomUUID(), url: 'https://checkout.example.invalid/owned-session', expiresAt: plan.expiresAt };
    await db.attachCheckout(f.id, plan.attemptId, plan.leaseId, session, 'test_gateway');
    expect(await other.prepareCheckout(f.id, booking.id, 'card', mutation(f.customer, 'resume-checkout'), 'test_gateway')).toEqual({ existing: session });
    expect((await admin.query('SELECT count(*)::int AS count FROM tamaya.pickup_checkouts WHERE reservation_id=$1', [booking.id])).rows[0].count).toBe(1);
    expect((await db.listReservations(f.id, f.customer))[0].status).toBe('awaiting_payment');
  });

  it('never reposts an unknown provider result and recovers only through a verified bound event', async () => {
    const f = await fixture(), booking = await approved(f);
    const plan = await db.prepareCheckout(f.id, booking.id, 'paypay', mutation(f.customer, 'first-provider-call'), 'test_gateway');
    if ('existing' in plan) throw new Error('Expected plan');
    await db.markCheckoutUnknown(f.id, plan.attemptId, plan.leaseId);
    clock = new Date(clock.getTime() + 61_000);
    await expect(other.prepareCheckout(f.id, booking.id, 'paypay', mutation(f.customer, 'do-not-repost'), 'test_gateway')).rejects.toMatchObject({ code: 'PAYMENT_RESULT_UNKNOWN' });
    expect((await admin.query('SELECT count(*)::int AS count FROM tamaya.pickup_checkouts WHERE reservation_id=$1', [booking.id])).rows[0].count).toBe(1);
    const event: VerifiedPaymentEvent = { provider: 'test_gateway', eventId: 'recovered-' + randomUUID(), reservationId: booking.id,
      storeId: f.id, sessionId: 'recovered-session-' + randomUUID(), status: 'paid', amountYen: booking.totalAmountYen,
      currency: 'JPY', occurredAt: clock.toISOString(), attemptId: plan.attemptId, method: 'paypay' };
    await expect(db.applyPaymentEvent({ ...event, attemptId: randomUUID() })).rejects.toBeDefined();
    await db.applyPaymentEvent(event);
    expect((await db.listReservations(f.id, f.customer))[0].status).toBe('paid');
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

  it('stops deleted-member notifications immediately and erases notes without removing paid financial records', async () => {
    const f = await fixture();
    const scoped = new PostgresCommerceDatabase(admin, { now: () => clock, storeId: f.id });
    const device = { installationId: randomUUID(), token: 'ExpoPushToken[' + randomUUID().replaceAll('-', '') + ']', platform: 'ios' as const, bookingUpdates: true, marketing: true };
    await db.registerPushDevice(f.id, device, mutation(f.customer, 'device-before-deletion'));
    const booking = await approved(f), event = await savedPaymentSession(f, booking);
    await db.applyPaymentEvent(event);
    await membership.requestDeletion(f.id, f.customer);
    expect(await scoped.claimPushJobs(100, 30)).toEqual([]);
    const pending = (await membership.pendingDeletions(f.projectId)).find(value => value.uid === f.customer.uid);
    expect(pending).toBeDefined();
    await membership.completeDeletion(pending!.id);
    const row = (await admin.query('SELECT member_id,note,status FROM tamaya.pickup_reservations WHERE id=$1', [booking.id])).rows[0];
    expect(row).toEqual({ member_id: null, note: '', status: 'paid' });
    expect((await admin.query('SELECT 1 FROM tamaya.push_devices WHERE store_id=$1 AND uid=$2', [f.id, f.customer.uid])).rowCount).toBe(0);
    expect((await admin.query('SELECT 1 FROM tamaya.push_deliveries WHERE store_id=$1', [f.id])).rowCount).toBe(0);
    expect((await admin.query('SELECT 1 FROM tamaya.pickup_payment_events WHERE reservation_id=$1', [booking.id])).rowCount).toBe(1);
    expect((await admin.query('SELECT 1 FROM tamaya.pickup_checkouts WHERE reservation_id=$1', [booking.id])).rowCount).toBe(1);
    expect((await db.listReservations(f.id, f.staff, true))[0].customer).toBeNull();
  });

  it('accepts a verified on-time capture even when its webhook is delayed beyond the payment deadline', async () => {
    const f = await fixture(), booking = await approved(f), event = await savedPaymentSession(f, booking);
    clock = new Date(new Date(booking.paymentExpiresAt!).getTime() + 1);
    await db.expireUnpaidReservations();
    expect((await db.listReservations(f.id, f.customer))[0].status).toBe('expired');
    await db.applyPaymentEvent(event);
    expect((await db.listReservations(f.id, f.customer))[0].status).toBe('paid');
  });

  it('uses the restricted server role for commerce while denying direct anonymous SQL', async () => {
    const f = await fixture();
    const runtimePool = new Pool({ connectionString: databaseUrl, options: '-c role=tamaya_api' });
    const runtime = new PostgresCommerceDatabase(runtimePool, { now: () => clock });
    try {
      expect(await runtime.schemaReady()).toBe(true);
      const product = await runtime.saveOffer(f.id, { name: '最小権限の検証', description: '', priceYen: 300, published: true }, mutation(f.staff, 'runtime-offer'));
      expect((await runtime.requestReservation(f.id, reservationInput(product), mutation(f.customer, 'runtime-request'))).totalAmountYen).toBe(600);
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
