import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import type { StoreInfo } from '../../shared/contracts.js';
import { PICKUP_POLICY_VERSION, type PickupOffer, type PickupReservation, type RequestPickupReservation } from '../../shared/commerce.js';
import { PostgresDatabase } from '../src/production/database.js';
import { PostgresCommerceDatabase } from '../src/production/commerceDatabase.js';
import type { ProductionIdentity, ProductionMutation } from '../src/production/types.js';

// Explicit disposable PostgreSQL only. These tests never call a real push or payment provider.
const databaseUrl = process.env.TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite('PostgreSQL pickup lifecycle, reminders and complete staff lists', () => {
  const admin = new Pool({ connectionString: databaseUrl, max: 8 });
  const independent = new Pool({ connectionString: databaseUrl, max: 5 });
  let clock = new Date('2026-12-10T03:00:00.000Z');
  const membership = new PostgresDatabase(admin, { now: () => clock });
  beforeAll(async () => { await membership.migrate(); }, 30_000);
  afterAll(async () => { await admin.end(); await independent.end(); });
  const mutation = (actor: ProductionIdentity, fingerprint: string, key = randomUUID()): ProductionMutation => ({ actor, fingerprint, idempotencyKey: key });
  const identity = (uid: string, projectId: string): ProductionIdentity => ({ uid, projectId, emailVerified: true, authTime: clock.getTime() / 1000 });

  async function fixture() {
    clock = new Date('2026-12-10T03:00:00.000Z');
    const id = `lifecycle-${randomUUID().slice(0, 12)}`, projectId = `demo-${id}`;
    const store: StoreInfo = {
      id, name: '取り置き運用の検証店', area: '試験専用', address: null, phone: null, hours: null, informationSource: null,
      products: [{ id: 'test', name: '検証用商品' }], operator: { name: '検証用', phone: '000', email: null },
      reward: { version: 'lifecycle-fixture-1', stampsRequired: 5, validityDays: 90, dailyLimit: 1, timeZone: 'Asia/Tokyo', minimumPurchaseYen: 500,
        redemptionMinimumPurchaseYen: 0, benefit: { kind: 'item', label: '試験用' }, eligibleProducts: ['検証用商品'], combinationRule: '試験用', operationsEnabled: true },
      legal: { termsVersion: 'test-terms', privacyVersion: 'test-privacy', termsText: '試験用規約', privacyText: '試験用方針', supportText: '試験用', privacyUrl: null, supportUrl: null },
    };
    const owner = identity(`owner-${id}`, projectId), staff = identity(`staff-${id}`, projectId), customer = identity(`customer-${id}`, projectId), unrelated = identity(`unrelated-${id}`, projectId);
    await membership.upsertStore(store, projectId); await membership.bootstrapOwner(id, owner.uid);
    const consent = { nickname: '架空の受取会員', acceptedTermsVersion: store.legal.termsVersion, acceptedPrivacyVersion: store.legal.privacyVersion };
    const member = await membership.register(id, customer, consent);
    await membership.register(id, unrelated, { ...consent, nickname: '別の架空会員' });
    await membership.register(id, staff, { ...consent, nickname: '架空スタッフ' });
    await membership.setStaff(id, staff.uid, 'staff', true, mutation(owner, 'fixture-staff'));
    const db = new PostgresCommerceDatabase(admin, { now: () => clock, storeId: id });
    const other = new PostgresCommerceDatabase(independent, { now: () => clock, storeId: id });
    const offer = await db.saveOffer(id, { name: '試験用どら焼き', description: '架空の商品', priceYen: 350, published: true }, mutation(staff, 'fixture-offer'));
    return { id, projectId, store, owner, staff, customer, unrelated, member, db, other, offer };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  function input(offer: PickupOffer, legacy = false): RequestPickupReservation {
    return { offerId: offer.id, expectedOfferVersion: offer.version, quantity: 2,
      desiredPickupAt: new Date(clock.getTime() + 2 * 3_600_000).toISOString(), note: '試験用の連絡', customerName: '試験 花子', customerPhone: '09012345678',
      ...(!legacy ? { acceptedPickupPolicyVersion: PICKUP_POLICY_VERSION } : {}) };
  }
  async function request(f: Fixture, legacy = false) {
    return f.db.requestReservation(f.id, input(f.offer, legacy), mutation(f.customer, `fixture-request-${randomUUID()}`));
  }
  async function approve(f: Fixture, reservation?: PickupReservation) {
    const booking = reservation ?? await request(f);
    return f.db.decideReservation(f.id, booking.id, { decision: 'approve', expectedVersion: booking.version }, mutation(f.staff, `fixture-approve-${randomUUID()}`));
  }
  async function device(f: Fixture, actor: ProductionIdentity) {
    await f.db.registerPushDevice(f.id, { installationId: randomUUID(), token: `ExpoPushToken[${randomUUID().replaceAll('-', '')}]`, platform: 'ios', bookingUpdates: true, marketing: false }, mutation(actor, 'fixture-device-' + randomUUID()));
  }
  async function deliveries(f: Fixture) {
    return (await admin.query('SELECT event_key,recipient_uid,audience,title,body,data FROM tamaya.push_deliveries WHERE store_id=$1 ORDER BY created_at,id', [f.id])).rows;
  }
  async function stored(f: Fixture, id: string) {
    return (await admin.query('SELECT * FROM tamaya.pickup_reservations WHERE store_id=$1 AND id=$2', [f.id, id])).rows[0];
  }

  it('records explicit policy acceptance while preserving legacy reservations and unrelated member balances', async () => {
    const f = await fixture(), modern = await request(f), legacy = await request(f, true);
    expect(modern.lifecycle).toEqual({ policyVersion: PICKUP_POLICY_VERSION, autoCancelAt: '2026-12-10T05:30:00.000Z', autoCancelPaused: false, autoCancelPausedAt: null, autoCancelledAt: null });
    expect(legacy).not.toHaveProperty('lifecycle');
    expect((await stored(f, modern.id)).pickup_policy_version).toBe(PICKUP_POLICY_VERSION);
    expect((await stored(f, legacy.id)).pickup_policy_version).toBeNull();
    expect((await membership.getMe(f.id, f.customer)).member).toMatchObject({ stamps: 0, coupons: [] });
    expect((await admin.query('SELECT 1 FROM tamaya.pickup_checkouts WHERE store_id=$1', [f.id])).rowCount).toBe(0);
    await expect(f.db.requestReservation(f.id, { ...input(f.offer), acceptedPickupPolicyVersion: 'older-policy' }, mutation(f.customer, 'stale-pickup-policy'))).rejects.toMatchObject({ statusCode: 409 });
  });

  it('resends unhandled requests at ten and thirty minutes once across independent workers', async () => {
    const f = await fixture(); await device(f, f.staff); await device(f, f.customer); await device(f, f.unrelated);
    await request(f);
    expect(await deliveries(f)).toHaveLength(1);
    clock = new Date('2026-12-10T03:09:59.999Z'); await f.db.processPickupLifecycle();
    expect(await deliveries(f)).toHaveLength(1);
    clock = new Date('2026-12-10T03:10:00.000Z');
    await Promise.all([f.db.processPickupLifecycle(), f.other.processPickupLifecycle()]);
    expect(await deliveries(f)).toHaveLength(2);
    clock = new Date('2026-12-10T03:30:00.000Z');
    await Promise.all([f.other.processPickupLifecycle(), f.db.processPickupLifecycle()]);
    const rows = await deliveries(f); expect(rows).toHaveLength(3);
    expect(rows.every(row => row.recipient_uid === f.staff.uid)).toBe(true);
    await f.other.processPickupLifecycle(); expect(await deliveries(f)).toHaveLength(3);
  });

  it('coalesces missed pending reminders instead of sending a burst after downtime', async () => {
    const f = await fixture(); await device(f, f.staff); await request(f);
    clock = new Date('2026-12-10T03:40:00.000Z'); await f.db.processPickupLifecycle();
    expect(await deliveries(f)).toHaveLength(2); // Original request + latest due reminder only.
    await f.other.processPickupLifecycle(); expect(await deliveries(f)).toHaveLength(2);
  });

  it('sends the approved pre-pickup, overdue and auto-cancel notices once to staff and its customer', async () => {
    const f = await fixture(); await device(f, f.staff); await device(f, f.customer); await device(f, f.unrelated);
    const booking = await approve(f);
    expect(await deliveries(f)).toHaveLength(2);
    clock = new Date('2026-12-10T04:29:59.999Z'); await f.db.processPickupLifecycle(); expect(await deliveries(f)).toHaveLength(2);
    clock = new Date('2026-12-10T04:30:00.000Z');
    await Promise.all([f.db.processPickupLifecycle(), f.other.processPickupLifecycle()]); expect(await deliveries(f)).toHaveLength(4);
    clock = new Date('2026-12-10T05:00:00.000Z');
    await Promise.all([f.db.processPickupLifecycle(), f.other.processPickupLifecycle()]); expect(await deliveries(f)).toHaveLength(6);
    expect((await stored(f, booking.id)).status).toBe('approved');
    clock = new Date('2026-12-10T05:30:00.000Z');
    await Promise.all([f.db.processPickupLifecycle(), f.other.processPickupLifecycle()]);
    const rows = await deliveries(f); expect(rows).toHaveLength(8);
    expect(new Set(rows.map(row => row.recipient_uid))).toEqual(new Set([f.staff.uid, f.customer.uid]));
    const cancelled = await stored(f, booking.id);
    expect(cancelled.status).toBe('cancelled'); expect(cancelled.auto_cancelled_at.toISOString()).toBe(clock.toISOString());
    for (const row of rows) {
      expect(JSON.stringify(row)).not.toContain('試験 花子'); expect(JSON.stringify(row)).not.toContain('09012345678'); expect(JSON.stringify(row)).not.toContain('試験用の連絡');
    }
    clock = new Date('2026-12-11T05:30:00.000Z'); await f.db.processPickupLifecycle(); expect(await deliveries(f)).toHaveLength(8);
    expect((await f.db.listReservationMessages(f.id, booking.id, f.customer)).canSend).toBe(true);
  });

  it('can notify the customer after a late approval even when the staff pre-pickup reminder was already processed', async () => {
    const f = await fixture(); await device(f, f.staff); await device(f, f.customer); const booking = await request(f);
    clock = new Date('2026-12-10T04:30:00.000Z'); await f.db.processPickupLifecycle();
    expect((await deliveries(f)).filter(row => row.audience === 'member')).toHaveLength(0);
    clock = new Date('2026-12-10T04:45:00.000Z'); await approve(f, booking); await f.db.processPickupLifecycle();
    const memberRows = (await deliveries(f)).filter(row => row.audience === 'member');
    expect(memberRows).toHaveLength(2); // Approval plus the still-relevant pre-pickup reminder.
    expect(memberRows.some(row => /近づいて/.test(row.title))).toBe(true);
    await f.other.processPickupLifecycle(); expect((await deliveries(f)).filter(row => row.audience === 'member')).toHaveLength(2);
  });

  it('replays uncertain original request and approval operations as the current cancelled reservation', async()=>{
    const f=await fixture();await device(f,f.staff);await device(f,f.customer);
    const originalInput=input(f.offer),requestMutation=mutation(f.customer,'one-original-request');
    const booking=await f.db.requestReservation(f.id,originalInput,requestMutation);
    const decision={decision:'approve' as const,expectedVersion:booking.version},approvalMutation=mutation(f.staff,'one-original-approval');
    const approved=await f.db.decideReservation(f.id,booking.id,decision,approvalMutation);
    expect(approved.status).toBe('approved');
    clock=new Date('2026-12-10T05:30:00.000Z');await f.db.processPickupLifecycle();
    const current=await stored(f,booking.id),noticeCount=(await deliveries(f)).length;
    const receiptCount=(await admin.query('SELECT 1 FROM tamaya.idempotency WHERE store_id=$1',[f.id])).rowCount;
    const requestReplay=await f.other.requestReservation(f.id,originalInput,requestMutation);
    const approveReplay=await f.other.decideReservation(f.id,booking.id,decision,approvalMutation);
    for(const replay of [requestReplay,approveReplay]){
      expect(replay.status).toBe('cancelled');expect(replay.version).toBe(current.version);
      expect(replay.lifecycle?.autoCancelledAt).toBe(clock.toISOString());
    }
    expect((await admin.query('SELECT 1 FROM tamaya.pickup_reservations WHERE store_id=$1',[f.id])).rowCount).toBe(1);
    expect((await admin.query('SELECT 1 FROM tamaya.idempotency WHERE store_id=$1',[f.id])).rowCount).toBe(receiptCount);
    expect(await deliveries(f)).toHaveLength(noticeCount);
  });

  it('does not enqueue stale pre-pickup or overdue reminders when the cancellation deadline is already missed', async () => {
    const f = await fixture(); await device(f, f.staff); await device(f, f.customer); const booking = await approve(f);
    clock = new Date('2026-12-10T06:00:00.000Z'); await f.db.processPickupLifecycle();
    expect((await stored(f, booking.id)).status).toBe('cancelled');
    const rows = await deliveries(f); expect(rows).toHaveLength(4); // Request + approval + one cancellation per audience.
    expect(rows.slice(2).every(row => /キャンセル/.test(row.title))).toBe(true);
  });

  it('cancels overdue requests without a registered notification device or successful push provider', async () => {
    const f = await fixture(), booking = await request(f);
    clock = new Date('2026-12-10T05:29:59.999Z'); await f.db.processPickupLifecycle();
    expect((await stored(f, booking.id)).status).toBe('requested');
    clock = new Date('2026-12-10T05:30:00.000Z'); expect(await f.db.processPickupLifecycle()).toBeGreaterThan(0);
    expect((await stored(f, booking.id)).status).toBe('cancelled'); expect(await deliveries(f)).toHaveLength(0);
    expect((await f.db.listReservations(f.id, f.customer))[0].lifecycle?.autoCancelledAt).toBe(clock.toISOString());
  });

  it('never sends later reminders or cancellation for already collected or rejected requests', async () => {
    const f = await fixture(); await device(f, f.staff); await device(f, f.customer);
    const accepted = await approve(f);
    await f.db.collectReservation(f.id, accepted.id, accepted.version, mutation(f.staff, 'finish-before-reminders'));
    const pending = await request(f);
    await f.db.decideReservation(f.id, pending.id, { decision: 'reject', expectedVersion: pending.version }, mutation(f.staff, 'reject-before-reminders'));
    const count = (await deliveries(f)).length;
    clock = new Date('2026-12-10T07:00:00.000Z'); await f.db.processPickupLifecycle();
    expect(await deliveries(f)).toHaveLength(count);
    expect((await stored(f, accepted.id)).status).toBe('collected'); expect((await stored(f, pending.id)).status).toBe('rejected');
  });

  it('keeps confirmed and unconfirmed legacy pickups outside the new thirty-minute cancellation policy', async () => {
    const f = await fixture(), accepted = await approve(f, await request(f, true)), pending = await request(f, true);
    clock = new Date('2026-12-10T06:00:00.000Z');
    await f.db.processPickupLifecycle(); await f.db.expirePendingReservations();
    expect((await stored(f, accepted.id)).status).toBe('approved');
    expect((await stored(f, pending.id)).status).toBe('expired');
    expect((await f.db.collectReservation(f.id, accepted.id, accepted.version, mutation(f.staff, 'collect-grandfathered'))).status).toBe('collected');
  });

  it('pauses before the cutoff, survives repeated maintenance and resumes past the cutoff with one immediate cancellation', async () => {
    const f = await fixture(); await device(f, f.staff); await device(f, f.customer); const booking = await approve(f);
    clock = new Date('2026-12-10T05:29:59.999Z');
    const pause = mutation(f.staff, 'pause-before-cutoff');
    const held = await f.db.setReservationAutoCancelPaused(f.id, booking.id, { expectedVersion: booking.version, paused: true }, pause);
    expect(held.lifecycle).toMatchObject({ autoCancelPaused: true, autoCancelPausedAt: clock.toISOString() });
    expect(await f.other.setReservationAutoCancelPaused(f.id, booking.id, { expectedVersion: booking.version, paused: true }, pause)).toEqual(held);
    clock = new Date('2026-12-10T06:00:00.000Z');
    await Promise.all([f.db.processPickupLifecycle(), f.other.processPickupLifecycle()]);
    expect((await stored(f, booking.id)).status).toBe('approved');
    const resume = mutation(f.staff, 'resume-late-held-booking');
    const cancelled = await f.db.setReservationAutoCancelPaused(f.id, booking.id, { expectedVersion: held.version, paused: false, confirmImmediateCancel: true }, resume);
    expect(cancelled.status).toBe('cancelled'); expect(cancelled.lifecycle).toMatchObject({ autoCancelPaused: false, autoCancelledAt: clock.toISOString() });
    expect(await f.other.setReservationAutoCancelPaused(f.id, booking.id, { expectedVersion: held.version, paused: false, confirmImmediateCancel: true }, resume)).toEqual(cancelled);
    const count = (await deliveries(f)).length; await f.other.processPickupLifecycle(); expect(await deliveries(f)).toHaveLength(count);
  });

  it('checks the authoritative cutoff before late pause and collection even when maintenance has not run', async () => {
    const f = await fixture(), booking = await approve(f);
    clock = new Date('2026-12-10T05:30:00.000Z');
    await expect(f.db.setReservationAutoCancelPaused(f.id, booking.id, { expectedVersion: booking.version, paused: true }, mutation(f.staff, 'late-pause'))).rejects.toMatchObject({ statusCode: 409 });
    await expect(f.db.collectReservation(f.id, booking.id, booking.version, mutation(f.staff, 'late-collection'))).rejects.toMatchObject({ statusCode: 409 });
    await f.db.processPickupLifecycle(); expect((await stored(f, booking.id)).status).toBe('cancelled');
  });

  it('allows explicit approval during the grace period or while staff have paused automatic cancellation', async () => {
    const f = await fixture(), pending = await request(f);
    clock = new Date('2026-12-10T05:15:00.000Z'); expect((await approve(f, pending)).status).toBe('approved');
    clock = new Date('2026-12-10T03:00:00.000Z'); const waiting = await request(f);
    const held = await f.db.setReservationAutoCancelPaused(f.id, waiting.id, { expectedVersion: waiting.version, paused: true }, mutation(f.staff, 'hold-pending'));
    clock = new Date('2026-12-10T07:00:00.000Z'); await f.db.processPickupLifecycle();
    expect((await approve(f, held)).status).toBe('approved');
  });

  it('restricts pause, dashboard and complete pages to current staff in the configured store', async () => {
    const f = await fixture(), otherStore = await fixture(), booking = await approve(f);
    for (const actor of [f.customer, f.unrelated, { ...f.staff, emailVerified: false }, { ...f.staff, projectId: 'wrong-project' }]) {
      await expect(f.db.setReservationAutoCancelPaused(f.id, booking.id, { expectedVersion: booking.version, paused: true }, mutation(actor, 'invalid-pause'))).rejects.toBeDefined();
      await expect(f.db.getStaffDashboard(f.id, actor)).rejects.toBeDefined();
      await expect(f.db.listStaffReservationsPage(f.id, actor, { filter: 'all' })).rejects.toBeDefined();
    }
    await expect(f.db.setReservationAutoCancelPaused(otherStore.id, booking.id, { expectedVersion: booking.version, paused: true }, mutation(otherStore.staff, 'foreign-store-pause'))).rejects.toMatchObject({ statusCode: 404 });
    const request = mutation(f.staff, 'pause-before-revoke');
    await f.db.setReservationAutoCancelPaused(f.id, booking.id, { expectedVersion: booking.version, paused: true }, request);
    await membership.setStaff(f.id, f.staff.uid, 'staff', false, mutation(f.owner, 'revoke-pauser'));
    await expect(f.other.setReservationAutoCancelPaused(f.id, booking.id, { expectedVersion: booking.version, paused: true }, request)).rejects.toMatchObject({ statusCode: 403 });
  });

  it('serializes competing pause and collect mutations so stale versions cannot overwrite a finished booking', async () => {
    const f = await fixture(), booking = await approve(f);
    const attempts = await Promise.allSettled([
      f.db.setReservationAutoCancelPaused(f.id, booking.id, { expectedVersion: booking.version, paused: true }, mutation(f.staff, 'race-pause')),
      f.other.collectReservation(f.id, booking.id, booking.version, mutation(f.staff, 'race-collect')),
    ]);
    expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.find(result => result.status === 'rejected')).toMatchObject({ reason: { statusCode: 409 } });
    const row = await stored(f, booking.id); expect(['approved', 'collected']).toContain(row.status);
  });

  it('samples the cancellation clock after a blocked row lock rather than accepting a stale pre-deadline pause', async () => {
    const f = await fixture(), booking = await approve(f), blocker = await admin.connect();
    let result: Promise<unknown> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM tamaya.pickup_reservations WHERE id=$1 FOR UPDATE', [booking.id]);
      clock = new Date('2026-12-10T05:29:59.999Z');
      result = f.other.setReservationAutoCancelPaused(f.id, booking.id, { expectedVersion: booking.version, paused: true }, mutation(f.staff, 'pause-waiting-on-row')).then(value => value, error => error);
      await vi.waitFor(async () => {
        const waiting = await admin.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query ILIKE '%pickup_reservations%' AND query ILIKE '%FOR UPDATE%'");
        expect(waiting.rowCount).toBeGreaterThan(0);
      }, { timeout: 5_000, interval: 20 });
      clock = new Date('2026-12-10T05:30:00.000Z');
      await blocker.query('COMMIT');
      expect(await result).toMatchObject({ statusCode: 409 });
      await f.db.processPickupLifecycle(); expect((await stored(f, booking.id)).status).toBe('cancelled');
    } finally {
      await blocker.query('ROLLBACK'); blocker.release();
      await result;
    }
  });

  it('requires a new explicit immediate-cancel acknowledgement if resume crosses the cutoff while blocked on a row lock', async () => {
    const f = await fixture(), booking = await approve(f);
    const held = await f.db.setReservationAutoCancelPaused(f.id,booking.id,{expectedVersion:booking.version,paused:true},mutation(f.staff,'pause-before-blocked-resume'));
    const blocker=await admin.connect(); let result:Promise<unknown>|undefined;
    try {
      await blocker.query('BEGIN'); await blocker.query('SELECT 1 FROM tamaya.pickup_reservations WHERE id=$1 FOR UPDATE',[booking.id]);
      clock=new Date('2026-12-10T05:29:59.999Z');
      result=f.other.setReservationAutoCancelPaused(f.id,booking.id,{expectedVersion:held.version,paused:false},mutation(f.staff,'resume-waiting-at-cutoff')).then(value=>value,error=>error);
      await vi.waitFor(async()=>{expect((await admin.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query ILIKE '%pickup_reservations%' AND query ILIKE '%FOR UPDATE%'")).rowCount).toBeGreaterThan(0);},{timeout:5_000,interval:20});
      clock=new Date('2026-12-10T05:30:00.000Z'); await blocker.query('COMMIT');
      expect(await result).toMatchObject({statusCode:409,code:'IMMEDIATE_CANCELLATION_CONFIRMATION_REQUIRED'});
      expect(await stored(f,booking.id)).toMatchObject({status:'approved',auto_cancel_paused:true,auto_cancelled_at:null});
      const cancelled=await f.db.setReservationAutoCancelPaused(f.id,booking.id,{expectedVersion:held.version,paused:false,confirmImmediateCancel:true},mutation(f.staff,'resume-with-explicit-late-confirmation'));
      expect(cancelled.status).toBe('cancelled');
    } finally {await blocker.query('ROLLBACK');blocker.release();await result;}
  });

  it('returns the current reservation when an old successful pause receipt is retried after collection', async()=>{
    const f=await fixture(),booking=await approve(f),pause=mutation(f.staff,'old-pause-replayed-after-collection');
    const held=await f.db.setReservationAutoCancelPaused(f.id,booking.id,{expectedVersion:booking.version,paused:true},pause);
    const collected=await f.db.collectReservation(f.id,booking.id,held.version,mutation(f.staff,'collect-before-pause-replay'));
    const replay=await f.other.setReservationAutoCancelPaused(f.id,booking.id,{expectedVersion:booking.version,paused:true},pause);
    expect(replay.status).toBe('collected');expect(replay.version).toBe(collected.version);
    expect((await admin.query('SELECT response FROM tamaya.idempotency WHERE store_id=$1 AND key=$2',[f.id,pause.idempotencyKey])).rows[0].response).toEqual({kind:'pickup_auto_cancel',reservationId:booking.id});
  });

  it('joins every bounded worker task and continues later chunks before surfacing one transaction failure', async()=>{
    const f=await fixture(),bookings:PickupReservation[]=[];
    for(let n=0;n<5;n++)bookings.push(await request(f));
    bookings.sort((a,b)=>a.id.localeCompare(b.id));
    const [fault,blocked,success,,laterChunk]=bookings;
    const name=`pickup_fault_${randomUUID().replaceAll('-','').slice(0,12)}`;
    const sequence=`${name}_sequence`,blocker=await independent.connect();
    let result:Promise<unknown>|undefined,settled=false;
    try {
      // nextval survives the deliberate rollback and proves the fault actually
      // happened before we assert that the blocked sibling has been joined.
      await admin.query(`CREATE SEQUENCE tamaya.${sequence};
        CREATE FUNCTION tamaya.${name}() RETURNS trigger LANGUAGE plpgsql AS $fault$
        BEGIN
          IF NEW.reservation_id='${fault.id}'::uuid THEN
            PERFORM nextval('tamaya.${sequence}');
            RAISE EXCEPTION 'fixture lifecycle insert failure';
          END IF;
          RETURN NEW;
        END $fault$;
        CREATE TRIGGER ${name} BEFORE INSERT ON tamaya.pickup_lifecycle_events
          FOR EACH ROW EXECUTE FUNCTION tamaya.${name}()`);
      await blocker.query('BEGIN');await blocker.query('SELECT 1 FROM tamaya.pickup_reservations WHERE id=$1 FOR UPDATE',[blocked.id]);
      clock=new Date('2026-12-10T03:10:00.000Z');
      result=f.db.processPickupLifecycle().then(value=>{settled=true;return value;},error=>{settled=true;return error;});
      await vi.waitFor(async()=>{
        expect((await admin.query(`SELECT is_called FROM tamaya.${sequence}`)).rows[0].is_called).toBe(true);
        expect((await admin.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query ILIKE '%pickup_reservations%' AND query ILIKE '%FOR UPDATE%'")).rowCount).toBeGreaterThan(0);
        expect((await admin.query('SELECT 1 FROM tamaya.pickup_lifecycle_events WHERE store_id=$1 AND reservation_id=$2',[f.id,success.id])).rowCount).toBe(1);
      },{timeout:5_000,interval:20});
      expect(settled,'A failed sibling must not leave a blocked task running after the worker promise settles').toBe(false);
      expect((await admin.query('SELECT 1 FROM tamaya.pickup_lifecycle_events WHERE store_id=$1 AND reservation_id=$2',[f.id,laterChunk.id])).rowCount).toBe(0);
      await blocker.query('COMMIT');
      const failure=await result;expect(failure).toBeInstanceOf(Error);expect((failure as Error).message).toContain('fixture lifecycle insert failure');
      const rows=(await admin.query('SELECT reservation_id FROM tamaya.pickup_lifecycle_events WHERE store_id=$1',[f.id])).rows;
      expect(rows).toHaveLength(4);expect(rows.map(row=>row.reservation_id).sort()).toEqual(bookings.filter(row=>row.id!==fault.id).map(row=>row.id).sort());
      expect((await admin.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query ILIKE '%pickup_reservations%' AND query ILIKE '%FOR UPDATE%'")).rowCount).toBe(0);
    } finally {
      await blocker.query('ROLLBACK');blocker.release();await result;
      await admin.query(`DROP TRIGGER IF EXISTS ${name} ON tamaya.pickup_lifecycle_events;
        DROP FUNCTION IF EXISTS tamaya.${name}();DROP SEQUENCE IF EXISTS tamaya.${sequence}`);
    }
  });

  it('uses a complete keyset list and server totals when active reservations exceed one hundred', async () => {
    const f = await fixture();
    await admin.query(`INSERT INTO tamaya.pickup_reservations
      (id,store_id,member_id,offer_id,product_name,unit_price_yen,quantity,total_amount_yen,desired_pickup_at,note,customer_name,customer_phone,status,created_at,updated_at,pickup_policy_version)
      SELECT gen_random_uuid(),$1,$2,$3,'大量予約の検証用',350,1,350,$4::timestamptz + n * interval '1 second','','架空一覧','09012345678','approved',$5,$5,$6
      FROM generate_series(1,125) n`, [f.id, f.member.id, f.offer.id, '2026-12-10T05:00:00Z', clock, PICKUP_POLICY_VERSION]);
    const dashboard = await f.db.getStaffDashboard(f.id, f.staff);
    expect(dashboard).toMatchObject({ japanDate: '2026-12-10', counts: { approved: 125, today: 125, all: 125 } });
    const first = await f.db.listStaffReservationsPage(f.id, f.staff, { filter: 'approved' });
    expect(first.reservations).toHaveLength(100); expect(first.total).toBe(125); expect(first.nextCursor).not.toBeNull();
    const second = await f.db.listStaffReservationsPage(f.id, f.staff, { filter: 'approved', cursor: first.nextCursor! });
    expect(second.reservations).toHaveLength(25); expect(second.nextCursor).toBeNull();
    const all = [...first.reservations, ...second.reservations]; expect(new Set(all.map(row => row.id)).size).toBe(125);
    expect(all.map(row => row.desiredPickupAt)).toEqual(all.map(row => row.desiredPickupAt).sort());
    await expect(f.db.listStaffReservationsPage(f.id, f.staff, { filter: 'today', cursor: first.nextCursor! })).rejects.toMatchObject({ statusCode: 400 });
    await expect(f.db.listStaffReservationsPage(f.id, f.staff, { filter: 'all', cursor: 'not-a-valid-cursor' })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('keeps all mixed pending and approved reservations in today pages even with more than one hundred newer history records', async () => {
    const f = await fixture();
    await admin.query(`INSERT INTO tamaya.pickup_reservations
      (id,store_id,member_id,offer_id,product_name,unit_price_yen,quantity,total_amount_yen,desired_pickup_at,note,customer_name,customer_phone,status,created_at,updated_at,pickup_policy_version)
      SELECT gen_random_uuid(),$1,$2,$3,'混合一覧の検証',350,1,350,$4::timestamptz+n*interval '1 second','','架空一覧','09012345678',
        CASE WHEN n<=130 AND n%2=1 THEN 'requested' WHEN n<=130 THEN 'approved' ELSE 'collected' END,$5::timestamptz,$5::timestamptz+n*interval '1 second',$6
      FROM generate_series(1,280) n`, [f.id, f.member.id, f.offer.id, '2026-12-10T05:00:00Z', clock, PICKUP_POLICY_VERSION]);
    expect((await f.db.getStaffDashboard(f.id, f.staff)).counts).toMatchObject({ all: 280, requested: 65, approved: 65, today: 130, history: 150 });
    const first = await f.db.listStaffReservationsPage(f.id, f.staff, { filter: 'today' });
    expect(first.total).toBe(130); expect(first.reservations).toHaveLength(100);
    expect(first.reservations.map(row=>row.status)).toEqual(Array.from({length:100},(_,index)=>index%2===0?'requested':'approved'));
    expect(first.reservations.map(row=>row.desiredPickupAt)).toEqual(first.reservations.map(row=>row.desiredPickupAt).sort());
    const next = await f.db.listStaffReservationsPage(f.id, f.staff, { filter: 'today', cursor: first.nextCursor! });
    expect(next.reservations).toHaveLength(30); expect(next.reservations.filter(row=>row.status==='requested')).toHaveLength(15); expect(next.reservations.filter(row=>row.status==='approved')).toHaveLength(15);
    expect(new Set([...first.reservations,...next.reservations].map(row => row.id)).size).toBe(130);
    expect((await f.db.listStaffReservationsPage(f.id, f.staff, { filter: 'history' })).total).toBe(150);
    clock=new Date('2026-12-10T15:00:00.000Z');
    await expect(f.db.listStaffReservationsPage(f.id,f.staff,{filter:'today',cursor:first.nextCursor!})).rejects.toMatchObject({statusCode:400});
    expect((await f.db.listStaffReservationsPage(f.id,f.staff,{filter:'today'})).total).toBe(0);
  });

  it('does not let more than two hundred held overdue reservations starve later cancellation work', async () => {
    const f = await fixture(), due = randomUUID();
    await admin.query(`INSERT INTO tamaya.pickup_reservations
      (id,store_id,member_id,offer_id,product_name,unit_price_yen,quantity,total_amount_yen,desired_pickup_at,note,customer_name,customer_phone,status,created_at,updated_at,pickup_policy_version,auto_cancel_paused,auto_cancel_paused_at)
      SELECT gen_random_uuid(),$1,$2,$3,'保留一覧の検証',350,1,350,$4::timestamptz-interval '1 hour','','架空一覧','09012345678','approved',$4,$4,$5,true,$4
      FROM generate_series(1,225) n`, [f.id, f.member.id, f.offer.id, clock, PICKUP_POLICY_VERSION]);
    await admin.query(`INSERT INTO tamaya.pickup_reservations
      (id,store_id,member_id,offer_id,product_name,unit_price_yen,quantity,total_amount_yen,desired_pickup_at,note,customer_name,customer_phone,status,created_at,updated_at,pickup_policy_version)
      VALUES($1,$2,$3,$4,'後続の期限到来',350,1,350,$5::timestamptz-interval '59 minutes','','架空一覧','09012345678','approved',$5,$5,$6)`, [due, f.id, f.member.id, f.offer.id, clock, PICKUP_POLICY_VERSION]);
    await f.db.processPickupLifecycle();
    expect((await stored(f, due)).status).toBe('cancelled');
    await f.other.processPickupLifecycle(); await f.db.processPickupLifecycle();
    expect((await admin.query("SELECT count(*)::integer AS count FROM tamaya.pickup_reservations WHERE store_id=$1 AND status='approved' AND auto_cancel_paused", [f.id])).rows[0].count).toBe(225);
    expect((await admin.query("SELECT count(DISTINCT reservation_id)::integer AS count FROM tamaya.pickup_lifecycle_events WHERE store_id=$1 AND event_key='overdue:staff'", [f.id])).rows[0].count).toBe(225);
    const later = await approve(f);
    clock = new Date(new Date(later.desiredPickupAt).getTime()+30*60_000); await f.db.processPickupLifecycle();
    expect((await stored(f, later.id)).status).toBe('cancelled');
  });

  it('drops stale unsent lifecycle notices at claim time after completion, changed approval or a newer reminder phase', async () => {
    const f = await fixture(); await device(f, f.staff); await device(f, f.customer); const booking = await request(f);
    clock = new Date('2026-12-10T03:10:00Z'); await f.db.processPickupLifecycle();
    clock = new Date('2026-12-10T03:30:00Z'); await f.db.processPickupLifecycle();
    const pendingJobs = await f.db.claimPushJobs(100,30);
    expect(pendingJobs.some(job => job.data.eventId.endsWith('pending10:staff'))).toBe(false);
    expect(pendingJobs.some(job => job.data.eventId.endsWith('pending30:staff'))).toBe(true);
    const approved = await approve(f, booking);
    clock = new Date('2026-12-10T04:30:00Z'); await f.db.processPickupLifecycle();
    await f.db.collectReservation(f.id, booking.id, approved.version, mutation(f.staff, 'complete-before-queued-push'));
    const afterCompletion = await f.other.claimPushJobs(100,30);
    expect(afterCompletion.some(job => job.data.eventId.startsWith('pickup-lifecycle:'))).toBe(false);
    expect((await admin.query("SELECT state,error_code FROM tamaya.push_deliveries WHERE store_id=$1 AND event_key LIKE 'pickup-lifecycle:%:before:%'", [f.id])).rows)
      .toEqual(expect.arrayContaining([{state:'failed',error_code:'reservation_changed'}]));
  });

  it('suppresses queued ten- and thirty-minute unanswered reminders once the pre-pickup phase is current', async()=>{
    const f=await fixture();await device(f,f.staff);const booking=await request(f);
    clock=new Date('2026-12-10T03:10:00Z');await f.db.processPickupLifecycle();
    clock=new Date('2026-12-10T03:30:00Z');await f.db.processPickupLifecycle();
    clock=new Date('2026-12-10T04:30:00Z');await f.db.processPickupLifecycle();
    const jobs=await f.other.claimPushJobs(100,30),lifecycle=jobs.filter(job=>job.data.eventId.startsWith('pickup-lifecycle:'));
    expect(lifecycle.map(job=>job.data.eventId)).toEqual([`pickup-lifecycle:${booking.id}:before:staff`]);
    const obsolete=(await admin.query("SELECT state,error_code FROM tamaya.push_deliveries WHERE store_id=$1 AND event_key LIKE 'pickup-lifecycle:%:pending%'",[f.id])).rows;
    expect(obsolete).toHaveLength(2);expect(obsolete.every(row=>row.state==='failed'&&row.error_code==='reservation_changed')).toBe(true);
  });

  it('does not claim a queued staff lifecycle reminder after its customer has withdrawn', async()=>{
    const f=await fixture();await device(f,f.staff);await device(f,f.customer);const booking=await approve(f);
    clock=new Date('2026-12-10T04:30:00Z');await f.db.processPickupLifecycle();
    expect((await deliveries(f)).some(row=>row.event_key.endsWith('before:staff'))).toBe(true);
    await membership.requestDeletion(f.id,{...f.customer,authTime:clock.getTime()/1000});
    const deletion=(await membership.pendingDeletions(f.projectId))[0];await membership.completeDeletion(deletion.id);
    expect((await f.other.claimPushJobs(100,30)).some(job=>job.data.eventId.startsWith('pickup-lifecycle:'))).toBe(false);
    expect((await admin.query("SELECT state,error_code FROM tamaya.push_deliveries WHERE store_id=$1 AND event_key=$2",[f.id,`pickup-lifecycle:${booking.id}:before:staff`])).rows[0])
      .toEqual({state:'failed',error_code:'reservation_changed'});
  });

  it('continues checking an accepted provider receipt rather than sending its stale notice again', async () => {
    const f = await fixture(); await device(f, f.staff); await device(f, f.customer); const booking = await approve(f);
    clock = new Date('2026-12-10T04:30:00Z'); await f.db.processPickupLifecycle();
    const jobs = await f.db.claimPushJobs(100,30), before = jobs.find(job => job.data.eventId.endsWith('before:member'))!;
    expect(before).toBeDefined();
    await f.db.markPushAccepted(before.id,before.leaseId,{ticketId:'local-fixture-ticket',checkAfter:new Date(clock.getTime()+1000)});
    await f.db.collectReservation(f.id,booking.id,booking.version,mutation(f.staff,'collect-after-provider-accepted'));
    clock = new Date('2026-12-10T04:40:00Z');
    const receipt = (await f.other.claimPushJobs(100,30)).find(job=>job.id===before.id);
    expect(receipt?.ticketId).toBe('local-fixture-ticket');
    await f.other.completePushJob(receipt!.id,receipt!.leaseId);
    expect((await admin.query('SELECT state,ticket_id FROM tamaya.push_deliveries WHERE id=$1',[before.id])).rows[0]).toEqual({state:'delivered',ticket_id:'local-fixture-ticket'});
  });

  it('counts today in Japan time and separates overdue and held active reservations from history', async () => {
    const f = await fixture(); clock = new Date('2026-12-10T15:05:00.000Z'); // Dec11 00:05 JST.
    await admin.query(`INSERT INTO tamaya.pickup_reservations
      (id,store_id,member_id,offer_id,product_name,unit_price_yen,quantity,total_amount_yen,desired_pickup_at,note,customer_name,customer_phone,status,created_at,updated_at,pickup_policy_version,auto_cancel_paused,auto_cancel_paused_at)
      SELECT gen_random_uuid(),$1,$2,$3,'JST境界',350,1,350,at,'','架空一覧','09012345678',status,$4,$4,$5,paused,CASE WHEN paused THEN $4::timestamptz ELSE NULL END
      FROM (VALUES ('2026-12-10T14:59:00Z'::timestamptz,'approved',false),('2026-12-10T15:00:00Z'::timestamptz,'approved',true),('2026-12-11T14:59:00Z'::timestamptz,'requested',false),('2026-12-11T15:00:00Z'::timestamptz,'approved',false),('2026-12-10T16:00:00Z'::timestamptz,'collected',false)) v(at,status,paused)`,
    [f.id, f.member.id, f.offer.id, clock, PICKUP_POLICY_VERSION]);
    const dashboard = await f.db.getStaffDashboard(f.id, f.staff);
    expect(dashboard.japanDate).toBe('2026-12-11');
    expect(dashboard.counts).toMatchObject({ requested: 1, approved: 3, today: 2, overdue: 2, held: 1, history: 1, all: 5 });
    const today = await f.db.listStaffReservationsPage(f.id, f.staff, { filter: 'today' });
    expect(today.reservations).toHaveLength(2); expect(today.reservations.every(row => ['requested', 'approved'].includes(row.status))).toBe(true);
  });

  it('keeps existing pickup and member functions available when lifecycle migration is missing', async () => {
    const f = await fixture(), legacy = await request(f, true);
    await admin.query('ALTER TABLE tamaya.pickup_lifecycle_events RENAME TO pickup_lifecycle_events_test_hidden');
    const fields = ['pickup_policy_version', 'auto_cancel_paused', 'auto_cancel_paused_at', 'auto_cancelled_at'];
    for (const field of fields) await admin.query(`ALTER TABLE tamaya.pickup_reservations RENAME COLUMN ${field} TO ${field}_test_hidden`);
    await admin.query('DELETE FROM tamaya.schema_migrations WHERE version=8');
    try {
      expect(await f.db.lifecycleSchemaReady()).toBe(false);
      expect((await f.db.listReservations(f.id, f.customer))[0].id).toBe(legacy.id);
      expect((await membership.getMe(f.id, f.customer)).member?.id).toBe(f.member.id);
      await expect(f.db.getStaffDashboard(f.id, f.staff)).rejects.toMatchObject({ statusCode: 503 });
      await expect(f.db.listStaffReservationsPage(f.id, f.staff, { filter: 'all' })).rejects.toMatchObject({ statusCode: 503 });
      await expect(f.db.requestReservation(f.id, input(f.offer), mutation(f.customer, 'policy-without-schema'))).rejects.toMatchObject({ statusCode: 503 });
      const created = await f.db.requestReservation(f.id, input(f.offer, true), mutation(f.customer, 'legacy-without-schema'));
      expect(created.status).toBe('requested');
      expect((await approve(f, created)).status).toBe('approved');
      clock = new Date('2026-12-10T06:00:00Z');
      expect(await f.db.expirePendingReservations()).toBeGreaterThanOrEqual(1);
    } finally {
      for (const field of fields) await admin.query(`ALTER TABLE tamaya.pickup_reservations RENAME COLUMN ${field}_test_hidden TO ${field}`);
      await admin.query('ALTER TABLE tamaya.pickup_lifecycle_events_test_hidden RENAME TO pickup_lifecycle_events');
      await admin.query('INSERT INTO tamaya.schema_migrations(version) VALUES(8) ON CONFLICT DO NOTHING');
    }
  });

  it('protects the deduplication ledger with forced RLS and private server grants, without customer content', async () => {
    const f = await fixture(); await request(f); clock = new Date('2026-12-10T03:10:00Z'); await f.db.processPickupLifecycle();
    expect((await admin.query("SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid='tamaya.pickup_lifecycle_events'::regclass")).rows)
      .toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
    await admin.query("DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF; IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF; END $$");
    const sql = await readFile(new URL('../supabase/008_pickup_lifecycle.sql', import.meta.url), 'utf8'); await admin.query(sql);
    for (const role of ['anon', 'authenticated']) expect((await admin.query("SELECT has_table_privilege($1,'tamaya.pickup_lifecycle_events','SELECT,INSERT,UPDATE,DELETE') AS allowed", [role])).rows[0].allowed).toBe(false);
    const rows = (await admin.query('SELECT * FROM tamaya.pickup_lifecycle_events WHERE store_id=$1', [f.id])).rows;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(['created_at', 'event_key', 'reservation_id', 'store_id']);
      expect(JSON.stringify(row)).not.toContain(f.customer.uid); expect(JSON.stringify(row)).not.toContain('09012345678'); expect(JSON.stringify(row)).not.toContain('試験 花子');
    }
    const client = await admin.connect();
    try { await client.query('BEGIN'); await client.query('SET LOCAL ROLE tamaya_api'); expect((await client.query('SELECT 1 FROM tamaya.pickup_lifecycle_events WHERE store_id=$1', [f.id])).rowCount).toBe(rows.length); }
    finally { await client.query('ROLLBACK'); client.release(); }
  });

  it('removes withdrawn held bookings from active counts without describing them as timed automatic cancellations', async()=>{
    const f=await fixture(),booking=await approve(f);
    await f.db.setReservationAutoCancelPaused(f.id,booking.id,{expectedVersion:booking.version,paused:true},mutation(f.staff,'hold-before-withdrawal'));
    await membership.requestDeletion(f.id,f.customer);const deletion=(await membership.pendingDeletions(f.projectId))[0];await membership.completeDeletion(deletion.id);
    const dashboard=await f.db.getStaffDashboard(f.id,f.staff);
    expect(dashboard.counts).toMatchObject({requested:0,approved:0,today:0,overdue:0,held:0,history:1,all:1});
    const page=await f.db.listStaffReservationsPage(f.id,f.staff,{filter:'history'});
    expect(page.reservations[0]).toMatchObject({status:'cancelled',customerName:'',customerPhone:'',note:'',lifecycle:{autoCancelledAt:null}});
    await f.db.processPickupLifecycle();expect((await stored(f,booking.id)).auto_cancelled_at).toBeNull();
  });

  it('reapplies additive migrations without enrolling old bookings or resetting a paused reservation', async () => {
    const f = await fixture(), modern = await approve(f), legacy = await request(f, true);
    const held = await f.db.setReservationAutoCancelPaused(f.id, modern.id, { expectedVersion: modern.version, paused: true }, mutation(f.staff, 'hold-before-migration-replay'));
    const before = await stored(f, modern.id);
    const sql = await readFile(new URL('../supabase/008_pickup_lifecycle.sql', import.meta.url), 'utf8');
    await admin.query(sql); await admin.query(sql);
    expect(await f.db.lifecycleSchemaReady()).toBe(true);
    expect(await stored(f, modern.id)).toEqual(before);
    expect((await f.db.listReservations(f.id, f.customer)).find(row => row.id === modern.id)?.lifecycle).toEqual(held.lifecycle);
    expect((await stored(f, legacy.id)).pickup_policy_version).toBeNull();
  });

  it('keeps cancelled reservation chat, erases withdrawn contacts, and cascades only a deleted reservation ledger', async () => {
    const f = await fixture(), booking = await approve(f);
    await f.db.sendReservationMessage(f.id, booking.id, '架空の連絡を保存', mutation(f.customer, 'chat-before-auto-cancel'));
    clock = new Date('2026-12-10T05:30:00Z'); await f.db.processPickupLifecycle();
    expect((await f.db.listReservationMessages(f.id, booking.id, f.customer)).messages.map(message => message.text)).toContain('架空の連絡を保存');
    await membership.requestDeletion(f.id, { ...f.customer, authTime: clock.getTime() / 1000 }); const deletion = (await membership.pendingDeletions(f.projectId))[0]; await membership.completeDeletion(deletion.id);
    expect(await stored(f, booking.id)).toMatchObject({ member_id: null, customer_name: '', customer_phone: '', note: '', status: 'cancelled' });
    expect((await admin.query('SELECT 1 FROM tamaya.pickup_messages WHERE reservation_id=$1', [booking.id])).rowCount).toBe(0);
    expect(JSON.stringify((await admin.query('SELECT * FROM tamaya.pickup_lifecycle_events WHERE reservation_id=$1', [booking.id])).rows)).not.toContain(f.customer.uid);
    await admin.query('DELETE FROM tamaya.pickup_reservations WHERE id=$1', [booking.id]);
    expect((await admin.query('SELECT 1 FROM tamaya.pickup_lifecycle_events WHERE reservation_id=$1', [booking.id])).rowCount).toBe(0);
  });
});
