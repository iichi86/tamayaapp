import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';

// Owner SQL controls its own transaction. Only TEST_DATABASE_URL may receive
// this disposable private database; runtime connection settings are never read.
const databaseUrl = process.env.TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
const LEGACY_MIGRATIONS = ['001_initial.sql', '003_staff_confirmed_visits.sql', '004_commerce.sql',
  '005_pickup_contacts.sql', '006_pickup_messages.sql', '007_birthday_rewards.sql',
  '008_pickup_lifecycle.sql', '009_store_updates.sql', '010_menu_layout.sql'];

suite('Tamaya 1.8.0 owner SQL: exact signup backfill and atomic update 11', () => {
  const administrative = new Pool({ connectionString: databaseUrl, max: 2 });
  const databaseName = 'tamaya_signup_bundle_' + randomUUID().replaceAll('-', '');
  let databaseCreated = false;
  let isolated: Pool | undefined;
  let connection: PoolClient;
  let bundle: string, canonical: string;
  let legacySources: string[];
  let approvedStore: Record<string, any>;

  beforeAll(async () => {
    [bundle, canonical, legacySources, approvedStore] = await Promise.all([
      readFile(new URL('../../deployment/tamaya-1.8.0-database.sql', import.meta.url), 'utf8'),
      readFile(new URL('../supabase/011_signup_rewards.sql', import.meta.url), 'utf8'),
      Promise.all(LEGACY_MIGRATIONS.map(name => readFile(new URL('../supabase/' + name, import.meta.url), 'utf8'))),
      readFile(new URL('../config/tamaya.json', import.meta.url), 'utf8').then(JSON.parse),
    ]);
    if (!/^tamaya_signup_bundle_[a-f0-9]{32}$/.test(databaseName)) throw new Error('Invalid isolated signup update-test database name');
    await administrative.query(`CREATE DATABASE "${databaseName}"`); databaseCreated = true;
    const target = new URL(databaseUrl!); target.pathname = '/' + databaseName;
    isolated = new Pool({ connectionString: target.toString(), max: 2 });
    connection = await isolated.connect();
    await connection.query(`DO $$ BEGIN
      IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    END $$;`);
  }, 30_000);
  afterAll(async () => {
    if (connection) { await connection.query('ROLLBACK').catch(() => undefined); connection.release(); }
    await isolated?.end();
    try { if (databaseCreated) await administrative.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`); }
    finally { await administrative.end(); }
  });

  async function legacy(projectId = 'tamayaapp', menuReady = true) {
    await connection.query('ROLLBACK'); await connection.query('DROP SCHEMA IF EXISTS tamaya CASCADE');
    for (const source of menuReady ? legacySources : legacySources.slice(0, -1)) await connection.query(source);
    const info = { ...approvedStore, signupReward: undefined, privateFixtureKey: { retained: true },
      legal: { ...approvedStore.legal, termsVersion: '2026-12-10-2', privacyVersion: '2026-12-10-2', termsText: '保持前の正式な利用規約' } };
    await connection.query('INSERT INTO tamaya.stores(id,firebase_project_id,info) VALUES($1,$2,$3)', ['tamaya', projectId, JSON.stringify(info)]);
    await connection.query('INSERT INTO tamaya.stores(id,firebase_project_id,info) VALUES($1,$2,$3)',
      ['other-store', 'tamayaapp', JSON.stringify({ ...info, id: 'other-store', name: '別店舗' })]);
    const active = randomUUID(), zeroStamps = randomUUID(), deletionPending = randomUUID(), pendingJob = randomUUID(), other = randomUUID();
    const members = [[active, 'tamaya', 'signup-active', '0123456789', 3, 'active'],
      [zeroStamps, 'tamaya', 'signup-zero', '0123456790', 0, 'active'],
      [deletionPending, 'tamaya', 'signup-deletion', '0123456791', 2, 'deletion_pending'],
      [pendingJob, 'tamaya', 'signup-pending-job', '0123456792', 4, 'active'],
      [other, 'other-store', 'signup-other', '0123456789', 1, 'active']];
    for (const [id, store, uid, number, stamps, state] of members) {
      await connection.query(`INSERT INTO tamaya.members(id,store_id,uid,number,nickname,stamps,state,terms_version,privacy_version,accepted_at)
        VALUES($1,$2,$3,$4,'既存の会員',$5,$6,'existing-terms','existing-privacy','2026-12-01T01:00:00Z')`, [id, store, uid, number, stamps, state]);
    }
    await connection.query(`INSERT INTO tamaya.deletion_jobs(id,firebase_project_id,uid,state)
      VALUES($1,$2,'signup-pending-job','pending')`, [randomUUID(), projectId]);
    const oldCoupon = randomUUID(), birthday = randomUUID();
    for (const [id, label, benefit, policy, minimum] of [[oldCoupon, '既存の生菓子', { kind: 'item', value: 1, label: '生菓子1個' }, 'stamp-v1', 0],
      [birthday, '誕生日300円引き', { kind: 'yen', value: 300, label: '誕生日300円引き' }, 'birthday-v1', 500]]) {
      await connection.query(`INSERT INTO tamaya.coupons(id,store_id,member_id,issued_at,expires_at,policy_version,benefit,eligible_products,combination_rule,redemption_minimum_purchase_yen)
        VALUES($1,'tamaya',$2,'2026-12-01T01:00:00Z','2026-12-31T14:59:59Z',$3,$4,'["生菓子"]','併用条件を保持',$5)`,
      [id, active, policy, JSON.stringify(benefit), minimum]);
      expect(label).toBeTruthy();
    }
    await connection.query(`INSERT INTO tamaya.member_birthdays(store_id,member_id,birth_month,registered_at,accepted_terms_version,accepted_privacy_version)
      VALUES('tamaya',$1,12,'2026-12-01T01:00:00Z','old-terms','old-privacy')`, [active]);
    await connection.query(`INSERT INTO tamaya.birthday_coupon_issues(store_id,member_id,issue_year,coupon_id,issued_at)
      VALUES('tamaya',$1,2026,$2,'2026-12-01T01:00:00Z')`, [active, birthday]);
    const offerId = randomUUID();
    await connection.query(`INSERT INTO tamaya.pickup_offers(id,store_id,name,description,price_yen,published,version,created_at,updated_at)
      VALUES($1,'tamaya','既存のお菓子','保持する説明',300,true,5,'2026-12-01T01:00:00Z','2026-12-14T01:00:00Z')`, [offerId]);
    await connection.query(`INSERT INTO tamaya.pickup_reservations(id,store_id,member_id,offer_id,product_name,unit_price_yen,quantity,total_amount_yen,
      desired_pickup_at,status,version,created_at,updated_at,customer_name,customer_phone)
      VALUES($1,'tamaya',$2,$3,'予約時のお菓子',300,2,600,'2026-12-25T06:00:00Z','approved',4,
        '2026-12-14T01:00:00Z','2026-12-14T02:00:00Z','架空のお客様','09000009999')`, [randomUUID(), active, offerId]);
    await connection.query(`INSERT INTO tamaya.calendar_day_overrides(store_id,date,status,opens_at,closes_at,note,version,updated_at)
      VALUES('tamaya','2026-12-25','closed',NULL,NULL,'保持する個別の休業日',4,'2026-12-14T01:00:00Z')`);
    await connection.query(`INSERT INTO tamaya.notices(id,store_id,title,body,updated_at,version,last_notified_version)
      VALUES($1,'tamaya','保持するお知らせ','保持する本文','2026-12-14T01:00:00Z',7,7)`, [randomUUID()]);
    if (menuReady) await connection.query(`INSERT INTO tamaya.menu_layouts(store_id,layout,version,updated_at) VALUES('tamaya',$1,7,'2026-12-15T01:00:00Z')`,
      [JSON.stringify({ unassignedColumns: 3, sections: [{ id: randomUUID(), title: '保存された分類', columns: 2, offerIds: [offerId] }] })]);
    expect((await connection.query('SELECT version FROM tamaya.schema_migrations ORDER BY version')).rows.map(row => row.version))
      .toEqual(menuReady ? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] : [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    return { active, zeroStamps, deletionPending, pendingJob, other };
  }
  async function schemaState() {
    return {
      versions: (await connection.query('SELECT version,applied_at FROM tamaya.schema_migrations ORDER BY version')).rows,
      table: (await connection.query(`SELECT c.relkind,c.relrowsecurity,c.relforcerowsecurity FROM pg_class c
        JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='tamaya' AND c.relname='signup_reward_tickets'`)).rows,
      menu: (await connection.query(`SELECT c.relkind,c.relrowsecurity,c.relforcerowsecurity FROM pg_class c
        JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='tamaya' AND c.relname='menu_layouts'`)).rows,
      menuPolicies: (await connection.query(`SELECT oid,polname,polroles,polqual,polwithcheck FROM pg_policy
        WHERE polrelid=to_regclass('tamaya.menu_layouts') ORDER BY polname`)).rows,
      columns: (await connection.query(`SELECT column_name,data_type,is_nullable,column_default FROM information_schema.columns
        WHERE table_schema='tamaya' AND table_name='signup_reward_tickets' ORDER BY ordinal_position`)).rows,
    };
  }
  async function preservedData(includeTickets = false, includeMenu = true) {
    const values: Record<string, unknown> = {};
    for (const table of ['members', 'coupons', 'member_birthdays', 'birthday_coupon_issues', 'pickup_offers', 'pickup_reservations',
      'notices', 'push_devices', 'push_deliveries', 'calendar_day_overrides', ...(includeMenu ? ['menu_layouts'] : []), ...(includeTickets ? ['signup_reward_tickets'] : [])]) {
      if (table === 'menu_layouts' && !(await connection.query("SELECT to_regclass('tamaya.menu_layouts') AS present")).rows[0].present) {
        values[table] = null; continue;
      }
      values[table] = (await connection.query(`SELECT to_jsonb(entry) AS value FROM tamaya.${table} AS entry ORDER BY to_jsonb(entry)::text`)).rows;
    }
    return values;
  }
  const stores = async () => (await connection.query('SELECT id,firebase_project_id,info,created_at FROM tamaya.stores ORDER BY id')).rows;
  async function apply(ready = true) {
    const result: unknown = await connection.query(bundle);
    const statements = Array.isArray(result) ? result : [result];
    const last = statements.at(-1) as { rows: unknown[] };
    expect(last.rows).toEqual([{ applied_updates: '1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11', signup_rewards_ready: ready }]);
  }
  async function rejectWithoutChanges(sql = bundle, expectedMessage?: RegExp) {
    const beforeSchema = await schemaState(), beforeData = await preservedData(), beforeStores = await stores();
    try {
      await expect(connection.query(sql)).rejects.toMatchObject({ code: 'P0001', ...(expectedMessage ? { message: expect.stringMatching(expectedMessage) } : {}) });
      await expect(connection.query('SELECT 1')).rejects.toMatchObject({ code: '25P02' });
    } finally { await connection.query('ROLLBACK'); }
    expect(await schemaState()).toEqual(beforeSchema); expect(await preservedData()).toEqual(beforeData); expect(await stores()).toEqual(beforeStores);
  }

  it('backfills one immutable ticket for every active eligible member without changing legacy data, stamps or privacy', async () => {
    const ids = await legacy(), beforeData = await preservedData(), beforeStores = await stores(), beforeSchema = await schemaState(); await apply();
    expect(await preservedData()).toEqual(beforeData);
    expect((await schemaState()).menuPolicies).toEqual(beforeSchema.menuPolicies);
    const afterStores = await stores();
    expect(afterStores[0]).toEqual(beforeStores[0]);
    expect(afterStores[1]).toEqual({ ...beforeStores[1], info: { ...beforeStores[1].info,
      signupReward: { enabled: true, version: 'signup-v1' },
      legal: { ...beforeStores[1].info.legal, termsVersion: approvedStore.legal.termsVersion, termsText: approvedStore.legal.termsText } } });
    const tickets = (await connection.query('SELECT * FROM tamaya.signup_reward_tickets ORDER BY member_id')).rows;
    expect(tickets.map(row => row.member_id).sort()).toEqual([ids.active, ids.zeroStamps].sort());
    expect(new Set(tickets.map(row => row.issued_at.toISOString())).size).toBe(1);
    for (const ticket of tickets) {
      expect(ticket.id).toMatch(/^signup-[a-f0-9-]{36}$/);
      expect(ticket).toMatchObject({ store_id: 'tamaya', used_at: null, benefit: { kind: 'yen', value: 100, label: '会員登録100円引きチケット' },
        eligible_products: ['店頭の商品'], combination_rule: approvedStore.reward.combinationRule,
        policy_version: 'signup-v1', redemption_minimum_purchase_yen: 500, used_purchase_amount_yen: null });
      expect('expires_at' in ticket).toBe(false);
    }
    expect((await schemaState()).table).toEqual([{ relkind: 'r', relrowsecurity: true, relforcerowsecurity: true }]);
    expect((await connection.query(`SELECT has_table_privilege('tamaya_api','tamaya.signup_reward_tickets','SELECT,INSERT,UPDATE,DELETE') AS api,
      has_table_privilege('anon','tamaya.signup_reward_tickets','SELECT') AS anon,
      has_table_privilege('authenticated','tamaya.signup_reward_tickets','SELECT') AS authenticated`)).rows[0]).toEqual({ api: true, anon: false, authenticated: false });
  });

  it('upgrades a database at update 9 through canonical 10 and 11, then preserves customized menus on rerun', async () => {
    await legacy('tamayaapp', false); const beforeData = await preservedData(false, false); await apply();
    expect(await preservedData(false, false)).toEqual(beforeData);
    expect((await connection.query('SELECT * FROM tamaya.menu_layouts')).rowCount).toBe(0);
    expect((await schemaState()).menu).toEqual([{ relkind: 'r', relrowsecurity: true, relforcerowsecurity: true }]);
    expect((await connection.query('SELECT * FROM tamaya.signup_reward_tickets')).rowCount).toBe(2);
    await connection.query(`INSERT INTO tamaya.menu_layouts(store_id,layout,version,updated_at)
      VALUES('tamaya','{"unassignedColumns":2,"sections":[]}',9,'2026-12-22T03:00:00Z')`);
    const customized = await preservedData(true), beforeStores = await stores(), beforeSchema = await schemaState(); await apply();
    expect(await preservedData(true)).toEqual(customized); expect(await stores()).toEqual(beforeStores); expect(await schemaState()).toEqual(beforeSchema);
  });

  it('keeps menu data when update 10 has compatible partial storage but no marker yet', async () => {
    await legacy(); await connection.query('DELETE FROM tamaya.schema_migrations WHERE version=10');
    const before = await preservedData(); await apply(); expect(await preservedData()).toEqual(before);
  });

  it('rejects incompatible partial update-10 storage before activating the registration program', async () => {
    await legacy('tamayaapp', false);
    await connection.query(`CREATE TABLE tamaya.menu_layouts(store_id text PRIMARY KEY,layout text NOT NULL,
      version integer NOT NULL,updated_at timestamptz NOT NULL)`);
    await rejectWithoutChanges(bundle, /menu_layouts has an unexpected schema/);
    expect((await schemaState()).table).toEqual([]);
    expect((await schemaState()).versions.some(row => row.version >= 10)).toBe(false);
  });

  it('reruns preserve original IDs, issue times, used state, snapshots, all data and the original marker', async () => {
    const { active } = await legacy(); await apply();
    await connection.query(`UPDATE tamaya.signup_reward_tickets SET used_at=issued_at+interval '1 minute' WHERE member_id=$1`, [active]);
    await connection.query(`UPDATE tamaya.stores SET info=jsonb_set(info,'{reward,combinationRule}','"later combination rule"') WHERE id='tamaya'`);
    const beforeSchema = await schemaState(), beforeData = await preservedData(true), beforeStores = await stores(); await apply();
    expect(await schemaState()).toEqual(beforeSchema); expect(await preservedData(true)).toEqual(beforeData); expect(await stores()).toEqual(beforeStores);
  });

  it('fills a registration gap during an older-server rollout exactly once while preserving original cohort times', async () => {
    await legacy(); await apply();
    const existing = (await connection.query('SELECT * FROM tamaya.signup_reward_tickets ORDER BY id')).rows;
    const later = randomUUID();
    await connection.query(`INSERT INTO tamaya.members(id,store_id,uid,number,nickname,stamps,terms_version,privacy_version)
      VALUES($1,'tamaya','old-server-gap','0123456799','後から登録',0,'old-terms','old-privacy')`, [later]);
    await apply(); await apply();
    expect((await connection.query('SELECT * FROM tamaya.signup_reward_tickets WHERE member_id<>$1 ORDER BY id', [later])).rows).toEqual(existing);
    expect((await connection.query('SELECT member_id FROM tamaya.signup_reward_tickets WHERE member_id=$1', [later])).rows).toEqual([{ member_id: later }]);
    expect((await connection.query('SELECT stamps FROM tamaya.members WHERE id=$1', [later])).rows).toEqual([{ stamps: 0 }]);
  });

  it('adopts a compatible partial table with forced RLS and removes existing public client grants', async () => {
    await legacy(); const table = canonical.match(/CREATE TABLE IF NOT EXISTS tamaya\.signup_reward_tickets \([\s\S]+?\n\);/)?.[0];
    expect(table).toBeTruthy(); await connection.query(table!);
    await connection.query('GRANT ALL ON tamaya.signup_reward_tickets TO PUBLIC,anon,authenticated');
    await apply();
    expect((await connection.query(`SELECT has_table_privilege('anon','tamaya.signup_reward_tickets','SELECT') AS anon,
      has_table_privilege('authenticated','tamaya.signup_reward_tickets','SELECT') AS authenticated`)).rows[0]).toEqual({ anon: false, authenticated: false });
    await expect(connection.query(`INSERT INTO tamaya.signup_reward_tickets SELECT 'signup-'||gen_random_uuid()::text,
      store_id,member_id,issued_at,used_at,benefit,eligible_products,combination_rule,policy_version,redemption_minimum_purchase_yen,used_purchase_amount_yen
      FROM tamaya.signup_reward_tickets LIMIT 1`)).rejects.toMatchObject({ code: '23505' });
  });

  it('a rerun never reactivates an intentionally disabled program or resets later legal changes', async () => {
    await legacy(); await apply();
    await connection.query(`UPDATE tamaya.stores SET info=jsonb_set(jsonb_set(info,'{signupReward,enabled}','false'),'{legal,termsText}','"later legal text"') WHERE id='tamaya'`);
    const beforeStores = await stores(), beforeData = await preservedData(true); await apply(false);
    expect(await stores()).toEqual(beforeStores); expect(await preservedData(true)).toEqual(beforeData);
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9])('rejects missing update %i before changing policy or creating tickets', async version => {
    await legacy(); await connection.query('DELETE FROM tamaya.schema_migrations WHERE version=$1', [version]);
    await rejectWithoutChanges(bundle, /既存の更新1〜9/); expect((await schemaState()).table).toEqual([]);
  });
  it('rejects unknown update 12 before changing store settings or creating tickets', async () => {
    await legacy(); await connection.query('INSERT INTO tamaya.schema_migrations(version) VALUES(12)');
    await rejectWithoutChanges(bundle, /未知の更新番号/); expect((await schemaState()).table).toEqual([]);
  });
  it('rejects the wrong Firebase project even if a different store has the required project', async () => {
    await legacy('different-project'); await rejectWithoutChanges(bundle, /店舗・Firebase/); expect((await schemaState()).table).toEqual([]);
  });
  it('rejects an absent API role before changing policy or creating tickets', async () => {
    await legacy();
    // A private catalog fixture avoids deleting a cluster-global role used by
    // other simultaneously running disposable databases.
    await connection.query("CREATE VIEW tamaya.pg_roles AS SELECT * FROM pg_catalog.pg_roles WHERE rolname<>'tamaya_api'");
    await connection.query('SET search_path=tamaya,pg_catalog');
    try { await rejectWithoutChanges(bundle, /店舗・Firebase/); expect((await schemaState()).table).toEqual([]); }
    finally { await connection.query('RESET search_path'); }
  });
  it('rejects a missing original store table before any update-11 DDL', async () => {
    await legacy(); await connection.query('ALTER TABLE tamaya.stores RENAME TO original_stores_temporarily_missing');
    const before = await schemaState();
    await expect(connection.query(bundle)).rejects.toMatchObject({ code: 'P0001', message: expect.stringMatching(/既存DB/) });
    await connection.query('ROLLBACK'); expect(await schemaState()).toEqual(before);
    expect((await schemaState()).table).toEqual([]);
  });
  it.each([
    ['unapproved terms', `jsonb_set(info,'{legal,termsVersion}','"unapproved"')`],
    ['unapproved privacy', `jsonb_set(info,'{legal,privacyVersion}','"unapproved"')`],
    ['different registration program', `jsonb_set(info,'{signupReward}','{"enabled":true,"version":"other-program"}')`],
    ['disabled operations', `jsonb_set(info,'{reward,operationsEnabled}','false')`],
  ])('rejects %s before a first distribution', async (_name, expression) => {
    await legacy(); await connection.query(`UPDATE tamaya.stores SET info=${expression} WHERE id='tamaya'`);
    await rejectWithoutChanges(bundle, /既存規約・登録特典/); expect((await schemaState()).table).toEqual([]);
  });
  it.each([
    ['wrong field type', (sql: string) => sql.replace('redemption_minimum_purchase_yen integer', 'redemption_minimum_purchase_yen bigint')],
    ['wrong primary key', (sql: string) => sql.replace('id text PRIMARY KEY', 'id text UNIQUE').replace('UNIQUE(store_id,member_id)', 'PRIMARY KEY(store_id,member_id)')],
    ['wrong member deletion policy', (sql: string) => sql.replace('ON DELETE SET NULL (member_id)', 'ON DELETE CASCADE')],
    ['wrong store deletion policy', (sql: string) => sql.replace('REFERENCES tamaya.stores(id) ON DELETE CASCADE', 'REFERENCES tamaya.stores(id)')],
    ['wrong minimum purchase constraint', (sql: string) => sql.replace('CHECK (redemption_minimum_purchase_yen=500)', 'CHECK (redemption_minimum_purchase_yen=499)')],
    ['wrong discount constraint', (sql: string) => sql.replace("benefit->'value'='100'::jsonb", "benefit->'value'='101'::jsonb")],
    ['unexpected expiration', (sql: string) => sql.replace('  member_id uuid,', '  member_id uuid,\n  expires_at timestamptz,')],
  ])('rejects malformed partial storage (%s) and rolls policy activation back', async (_name, change) => {
    await legacy(); const table = canonical.match(/CREATE TABLE IF NOT EXISTS tamaya\.signup_reward_tickets \([\s\S]+?\n\);/)?.[0];
    expect(table).toBeTruthy(); await connection.query(change(table!));
    await rejectWithoutChanges(bundle, /unexpected schema/);
    expect((await schemaState()).versions.some(row => row.version === 11)).toBe(false);
  });
  it('rolls back new table, backfilled tickets, approved store changes and marker if a later statement fails', async () => {
    await legacy('tamayaapp', false);
    const failing = bundle.replace('\nCOMMIT;', () => "\nDO $$ BEGIN RAISE EXCEPTION 'injected local-only failure'; END $$;\nCOMMIT;");
    expect(failing).not.toBe(bundle); await rejectWithoutChanges(failing, /injected local-only failure/);
    expect((await schemaState()).table).toEqual([]); expect((await schemaState()).menu).toEqual([]);
    expect((await schemaState()).versions.some(row => row.version >= 10)).toBe(false);
  });
});
