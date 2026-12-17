import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import type { StoreInfo } from '../../shared/contracts.js';
import type { MenuLayoutSection, SaveMenuLayout } from '../../shared/menuLayout.js';
import { PostgresDatabase } from '../src/production/database.js';
import { PostgresCommerceDatabase } from '../src/production/commerceDatabase.js';
import { menuLayoutSchemaReady, normalizeMenuLayout, readMenuLayout, saveMenuLayoutInTransaction } from '../src/production/menuLayoutDatabase.js';
import type { ProductionIdentity, ProductionMutation } from '../src/production/types.js';

const section = (offerIds: string[] = [], title = '生菓子'): MenuLayoutSection => ({ id: randomUUID(), title, description: 'お店が選んだ分類', columns: 2, offerIds });
const layout = (sections = [section()], expectedVersion = 0): SaveMenuLayout => ({ expectedVersion, unassignedColumns: 2, sections });

describe('menu layout input validation', () => {
  it('normalizes labels and UUID case while retaining category and offer order', () => {
    const a = section([randomUUID().toUpperCase(), randomUUID()], '  季節のお菓子  ');
    a.id = a.id.toUpperCase();
    expect(normalizeMenuLayout(layout([a]))).toEqual(layout([{ ...a, id: a.id.toLowerCase(), title: a.title.trim(), offerIds: a.offerIds.map(id => id.toLowerCase()) }]));
  });
  it('rejects duplicate category IDs and placement of an offer in multiple categories', () => {
    const a = section([randomUUID()]), b = section([a.offerIds[0]]);
    for (const sections of [[a, { ...a, id: a.id.toUpperCase() }], [a, b]]) expect(() => normalizeMenuLayout(layout(sections))).toThrow();
  });
  it('validates bounded complete data, plain objects and nonnegative expected versions', () => {
    const invalid = [null, [], {}, { ...layout(), extra: true }, { ...layout(), expectedVersion: -1 }, { ...layout(), expectedVersion: 2_147_483_647 },
      { ...layout(), unassignedColumns: '2' }, { ...layout(), unassignedColumns: 4 }, layout([section([], ' ')]), layout([section([], 'a'.repeat(81))]),
      layout([{ ...section(), columns: 0 as never }]), layout([{ ...section(), description: 'a'.repeat(301) }]),
      layout([{ ...section(), offerIds: ['invalid'] }]), layout([{ ...section(), extra: true } as never]),
      layout(Array.from({ length: 101 }, () => section())), layout([section(Array.from({ length: 1001 }, () => randomUUID()))]),
      layout([section([], '改行\n禁止')]), layout([{ ...section(), description: '制御\u0000文字' }])];
    for (const value of invalid) expect(() => normalizeMenuLayout(value)).toThrow();
  });
  it('accepts the supported maxima without truncating multibyte labels or product lists', () => {
    const groups = Array.from({ length: 100 }, () => ({ ...section(Array.from({ length: 10 }, () => randomUUID()), 'あ'.repeat(80)), description: '和'.repeat(300) }));
    const value = normalizeMenuLayout(layout(groups));
    expect(value.sections).toHaveLength(100); expect(value.sections.flatMap(item => item.offerIds)).toHaveLength(1000);
    expect(value.sections[0].title).toHaveLength(80);
  });
});

// Disposable PostgreSQL only. No Firebase, push, external accounts or production writes.
const databaseUrl = process.env.TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
suite('PostgreSQL customizable menu categories and columns', () => {
  const admin = new Pool({ connectionString: databaseUrl, max: 5 });
  const independent = new Pool({ connectionString: databaseUrl, max: 4 });
  const clock = new Date('2026-12-16T01:00:00.000Z');
  const membership = new PostgresDatabase(admin, { now: () => clock });
  const db = new PostgresCommerceDatabase(admin, { now: () => clock });
  const other = new PostgresCommerceDatabase(independent, { now: () => clock });
  beforeAll(async () => {
    await admin.query("DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF; IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF; END $$");
    await membership.migrate();
  }, 30_000);
  afterAll(async () => { await admin.end(); await independent.end(); });
  const mutation = (actor: ProductionIdentity, fingerprint: string, key = randomUUID()): ProductionMutation => ({ actor, fingerprint, idempotencyKey: key });
  const identity = (uid: string, projectId: string): ProductionIdentity => ({ uid, projectId, emailVerified: true, authTime: clock.getTime() / 1000 });
  async function fixture() {
    const id = `menu-${randomUUID().slice(0, 12)}`, projectId = `demo-${id}`;
    const store: StoreInfo = {
      id, name: 'メニュー検証店', area: '検証', address: null, phone: null, hours: null, informationSource: null, products: [],
      operator: { name: '検証用', phone: '000', email: null },
      reward: { version: 'menu-test-1', stampsRequired: 5, validityDays: 90, dailyLimit: 1, timeZone: 'Asia/Tokyo', minimumPurchaseYen: 500, redemptionMinimumPurchaseYen: 0,
        benefit: { kind: 'item', label: '検証用特典' }, eligibleProducts: ['検証用商品'], combinationRule: '検証用', operationsEnabled: true },
      legal: { termsVersion: 'test-terms', privacyVersion: 'test-privacy', termsText: 'テスト', privacyText: 'テスト', supportText: 'テスト', privacyUrl: null, supportUrl: null },
    };
    const owner = identity(`owner-${id}`, projectId), staff = identity(`staff-${id}`, projectId), customer = identity(`customer-${id}`, projectId);
    await membership.upsertStore(store, projectId); await membership.bootstrapOwner(id, owner.uid);
    const memberInput = { nickname: '架空会員', acceptedTermsVersion: store.legal.termsVersion, acceptedPrivacyVersion: store.legal.privacyVersion };
    await membership.register(id, staff, memberInput); await membership.setStaff(id, staff.uid, 'staff', true, mutation(owner, 'fixture-staff'));
    await membership.register(id, customer, memberInput);
    const published = await db.saveOffer(id, { name: '季節の団子', description: '公開商品', priceYen: 300, published: true }, mutation(staff, 'published-offer'));
    const draft = await db.saveOffer(id, { name: '未公開の商品', description: '下書きだけの説明', priceYen: 550, published: false }, mutation(staff, 'draft-offer'));
    return { id, projectId, store, owner, staff, customer, published, draft };
  }

  it('returns a usable two-column default without writing a row or changing an offer', async () => {
    const f = await fixture();
    expect(await db.menuLayoutSchemaReady()).toBe(true);
    expect(await db.getMenuLayout(f.id)).toEqual({ ready: true, version: 0, unassignedColumns: 2, sections: [] });
    expect((await admin.query('SELECT 1 FROM tamaya.menu_layouts WHERE store_id=$1', [f.id])).rowCount).toBe(0);
    expect(await db.listOffers(f.id)).toEqual([f.published]);
  });
  it('persists category and offer order but exposes only published IDs and nonempty public categories', async () => {
    const f = await fixture(), a = section([f.draft.id, f.published.id]), b = section([f.draft.id], '下書きの分類');
    // Each offer has one category. Public projection also omits categories containing only drafts.
    a.offerIds = [f.published.id];
    const saved = await db.saveMenuLayout(f.id, { ...layout([a, b]), unassignedColumns: 3 }, mutation(f.staff, 'save-groups'));
    expect(saved).toEqual({ ready: true, version: 1, unassignedColumns: 3, sections: [a, b] });
    expect(await db.getMenuLayout(f.id)).toEqual({ ...saved, sections: [a] });
    expect(await db.getMenuLayout(f.id, f.staff, true)).toEqual(saved);
    await db.saveOffer(f.id, { ...f.draft, id: f.draft.id, expectedVersion: f.draft.version, published: true }, mutation(f.staff, 'publish-draft'));
    expect((await db.getMenuLayout(f.id)).sections).toEqual([a, b]);
  });
  it('filters draft/foreign IDs even if a manually corrupted stored layout references them', async () => {
    const f = await fixture(), foreign = await fixture();
    const a = section([f.published.id, f.draft.id, foreign.published.id]);
    await admin.query('INSERT INTO tamaya.menu_layouts(store_id,layout,version,updated_at) VALUES($1,$2,1,$3)', [f.id, JSON.stringify({ unassignedColumns: 1, sections: [a] }), clock]);
    expect((await db.getMenuLayout(f.id)).sections).toEqual([{ ...a, offerIds: [f.published.id] }]);
    expect((await db.getMenuLayout(f.id, f.staff, true)).sections).toEqual([{ ...a, offerIds: [f.published.id, f.draft.id] }]);
  });
  it('replays an operation once without rewriting a newer staff arrangement', async () => {
    const f = await fixture(), first = layout([section([f.published.id])]), op = mutation(f.staff, 'first-arrangement');
    const one = await db.saveMenuLayout(f.id, first, op);
    const two = await db.saveMenuLayout(f.id, layout([{ ...first.sections[0], title: '二つ目の分類', columns: 3 }], one.version), mutation(f.staff, 'second-arrangement'));
    expect(await db.saveMenuLayout(f.id, first, op)).toEqual(one);
    expect(await db.getMenuLayout(f.id, f.staff, true)).toEqual(two);
    expect((await admin.query("SELECT count(*)::int AS n FROM tamaya.audit_log WHERE store_id=$1 AND action='menu_layout_saved'", [f.id])).rows[0].n).toBe(2);
    await expect(db.saveMenuLayout(f.id, { ...first, unassignedColumns: 1 }, { ...op, fingerprint: 'different-body' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });
  it('serializes two independent first saves and rejects the stale writer without partial changes', async () => {
    const f = await fixture(), a = layout([section([f.published.id])]), b = layout([section([f.draft.id])]);
    const results = await Promise.allSettled([db.saveMenuLayout(f.id, a, mutation(f.staff, 'parallel-a')), other.saveMenuLayout(f.id, b, mutation(f.owner, 'parallel-b'))]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toEqual([expect.objectContaining({ reason: expect.objectContaining({ code: 'MENU_LAYOUT_CHANGED', statusCode: 409 }) })]);
    const actual = await db.getMenuLayout(f.id, f.staff, true);
    expect(actual.version).toBe(1); expect([a.sections[0].id, b.sections[0].id]).toContain(actual.sections[0].id);
    expect((await admin.query("SELECT count(*)::int AS n FROM tamaya.audit_log WHERE store_id=$1 AND action='menu_layout_saved'", [f.id])).rows[0].n).toBe(1);
  });
  it('deleting categories only ungroups products and retains a monotonic version to reject old editors', async () => {
    const f = await fixture(), original = layout([section([f.published.id])]);
    await db.saveMenuLayout(f.id, original, mutation(f.staff, 'group'));
    const cleared = await db.saveMenuLayout(f.id, layout([], 1), mutation(f.staff, 'ungroup'));
    expect(cleared).toEqual({ ready: true, version: 2, unassignedColumns: 2, sections: [] });
    await expect(db.saveMenuLayout(f.id, original, mutation(f.staff, 'stale-before-create'))).rejects.toMatchObject({ code: 'MENU_LAYOUT_CHANGED', statusCode: 409 });
    expect(await db.listOffers(f.id)).toEqual([f.published]);
  });
  it('rejects missing/foreign/duplicate offer placements atomically', async () => {
    const f = await fixture(), foreign = await fixture();
    for (const input of [layout([section([randomUUID()])]), layout([section([foreign.published.id])]), layout([section([f.published.id]), section([f.published.id])])]) {
      await expect(db.saveMenuLayout(f.id, input, mutation(f.staff, 'bad-placement'))).rejects.toMatchObject({ statusCode: 400 });
    }
    expect((await db.getMenuLayout(f.id)).version).toBe(0);
    expect((await admin.query("SELECT 1 FROM tamaya.audit_log WHERE store_id=$1 AND action='menu_layout_saved'", [f.id])).rowCount).toBe(0);
  });
  it('keeps product versions, prices and booked product snapshots unchanged by presentation edits', async () => {
    const f = await fixture();
    const reservation = await db.requestReservation(f.id, { offerId: f.published.id, expectedOfferVersion: f.published.version, quantity: 2,
      desiredPickupAt: '2026-12-16T07:00:00.000Z', note: '', customerName: '架空会員', customerPhone: '09000000000' }, mutation(f.customer, 'pickup'));
    await db.saveMenuLayout(f.id, layout([section([f.published.id])]), mutation(f.staff, 'arrange'));
    expect(await db.listOffers(f.id)).toEqual([f.published]);
    expect(await db.listReservations(f.id, f.customer)).toEqual([reservation]);
  });
  it('requires current verified staff membership and the configured Firebase project for private reads and saves', async () => {
    const f = await fixture(), input = layout([section([f.published.id])]);
    const invalid: Array<[ProductionIdentity, string]> = [[f.customer, 'FORBIDDEN'], [{ ...f.staff, projectId: 'foreign-project' }, 'UNAUTHENTICATED'], [{ ...f.staff, emailVerified: false }, 'EMAIL_NOT_VERIFIED']];
    for (const [actor, code] of invalid) {
      await expect(db.getMenuLayout(f.id, actor, true)).rejects.toMatchObject({ code });
      await expect(db.saveMenuLayout(f.id, input, mutation(actor, 'invalid-actor'))).rejects.toMatchObject({ code });
    }
    await admin.query('UPDATE tamaya.staff SET active=false WHERE store_id=$1 AND uid=$2', [f.id, f.staff.uid]);
    await expect(db.saveMenuLayout(f.id, input, mutation(f.staff, 'revoked'))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await db.getMenuLayout(f.id)).version).toBe(0);
  });
  it('blocks a staff account pending deletion before returning private categories or saving', async () => {
    const f = await fixture();
    await admin.query('INSERT INTO tamaya.deletion_jobs(id,firebase_project_id,uid) VALUES($1,$2,$3)', [randomUUID(), f.projectId, f.staff.uid]);
    await expect(db.getMenuLayout(f.id, f.staff, true)).rejects.toMatchObject({ code: 'ACCOUNT_DELETING', statusCode: 410 });
    await expect(db.saveMenuLayout(f.id, layout(), mutation(f.staff, 'deleting'))).rejects.toMatchObject({ code: 'ACCOUNT_DELETING', statusCode: 410 });
  });
  it('safely reports preparation on a legacy marker or missing table without parsing new-table statements', async () => {
    const f = await fixture(), client = await admin.connect();
    try {
      for (const change of ['DELETE FROM tamaya.schema_migrations WHERE version=10', 'ALTER TABLE tamaya.menu_layouts RENAME TO menu_layouts_legacy_test']) {
        await client.query('BEGIN');
        try {
          await client.query(change);
          expect(await menuLayoutSchemaReady(client)).toBe(false);
          expect(await readMenuLayout(client, f.id)).toEqual({ ready: false, version: 0, unassignedColumns: 2, sections: [] });
          await expect(saveMenuLayoutInTransaction(client, f.id, layout(), clock)).rejects.toMatchObject({ code: 'MENU_LAYOUT_NOT_READY', statusCode: 503 });
        } finally { await client.query('ROLLBACK'); }
      }
    } finally { client.release(); }
  });
  it('enables forced RLS and grants no direct client access while the server role can read its table', async () => {
    const policy = (await admin.query("SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid='tamaya.menu_layouts'::regclass")).rows[0];
    expect(policy).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    for (const role of ['anon', 'authenticated']) expect((await admin.query("SELECT has_table_privilege($1,'tamaya.menu_layouts','SELECT,INSERT,UPDATE,DELETE') AS allowed", [role])).rows[0].allowed).toBe(false);
    const client = await admin.connect();
    try { await client.query('BEGIN'); await client.query('SET LOCAL ROLE tamaya_api'); await client.query('SELECT store_id,layout,version FROM tamaya.menu_layouts LIMIT 1'); }
    finally { await client.query('ROLLBACK'); client.release(); }
  });
  it('lists more than the former 100-product ceiling for customizable menus', async () => {
    const f = await fixture();
    await admin.query(`INSERT INTO tamaya.pickup_offers(id,store_id,name,description,price_yen,published,created_at,updated_at)
      SELECT gen_random_uuid(),$1,'商品'||n,'',300,true,$2,$2 FROM generate_series(1,120) n`, [f.id, clock]);
    expect(await db.listOffers(f.id)).toHaveLength(121);
    expect(await db.listOffers(f.id, f.staff, true)).toHaveLength(122);
  });
});
