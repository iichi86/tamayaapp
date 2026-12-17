import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';

// Owner SQL has its own transaction. Its private database is created only on
// the explicitly supplied disposable test instance, never the runtime DB.
const databaseUrl = process.env.TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
const LEGACY_MIGRATIONS = ['001_initial.sql', '003_staff_confirmed_visits.sql', '004_commerce.sql',
  '005_pickup_contacts.sql', '006_pickup_messages.sql', '007_birthday_rewards.sql', '008_pickup_lifecycle.sql', '009_store_updates.sql'];

suite('Tamaya 1.7.0 owner update SQL (canonical update 10 and atomic preflight)', () => {
  const administrative = new Pool({ connectionString: databaseUrl, max: 2 });
  const databaseName = 'tamaya_menu_bundle_' + randomUUID().replaceAll('-', '');
  let databaseCreated = false;
  let isolated: Pool | undefined;
  let connection: PoolClient;
  let bundle: string;
  let legacySources: string[];

  beforeAll(async () => {
    bundle = await readFile(new URL('../../deployment/tamaya-1.7.0-database.sql', import.meta.url), 'utf8');
    legacySources = await Promise.all(LEGACY_MIGRATIONS.map(name => readFile(new URL('../supabase/' + name, import.meta.url), 'utf8')));
    if (!/^tamaya_menu_bundle_[a-f0-9]{32}$/.test(databaseName)) throw new Error('Invalid isolated menu update-test database name');
    await administrative.query(`CREATE DATABASE "${databaseName}"`);
    databaseCreated = true;
    const target = new URL(databaseUrl!); target.pathname = '/' + databaseName;
    isolated = new Pool({ connectionString: target.toString(), max: 2 });
    connection = await isolated.connect();
  }, 30_000);
  afterAll(async () => {
    if (connection) { await connection.query('ROLLBACK').catch(() => undefined); connection.release(); }
    await isolated?.end();
    try { if (databaseCreated) await administrative.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`); }
    finally { await administrative.end(); }
  });

  async function legacy(projectId = 'tamayaapp') {
    await connection.query('ROLLBACK');
    await connection.query('DROP SCHEMA IF EXISTS tamaya CASCADE');
    for (const source of legacySources) await connection.query(source);
    await connection.query('INSERT INTO tamaya.stores(id,firebase_project_id,info) VALUES($1,$2,$3)',
      ['tamaya', projectId, JSON.stringify({ id: 'tamaya', name: 'メニュー更新SQLだけの架空店舗' })]);
    const offerId = randomUUID(), memberId = randomUUID();
    await connection.query(`INSERT INTO tamaya.pickup_offers(id,store_id,name,description,price_yen,published,version,created_at,updated_at)
      VALUES($1,'tamaya','既存のお菓子','保持する説明',300,true,5,'2026-12-01T01:00:00Z','2026-12-14T01:00:00Z')`, [offerId]);
    await connection.query(`INSERT INTO tamaya.members(id,store_id,uid,number,nickname,stamps,terms_version,privacy_version,accepted_at)
      VALUES($1,'tamaya','menu-bundle-member','0123456789','架空の会員',3,'existing-terms','existing-privacy','2026-12-01T01:00:00Z')`, [memberId]);
    await connection.query(`INSERT INTO tamaya.pickup_reservations(id,store_id,member_id,offer_id,product_name,unit_price_yen,quantity,total_amount_yen,
      desired_pickup_at,status,version,created_at,updated_at,customer_name,customer_phone)
      VALUES($1,'tamaya',$2,$3,'予約時のお菓子',300,2,600,'2026-12-20T06:00:00Z','approved',4,
        '2026-12-14T01:00:00Z','2026-12-14T02:00:00Z','架空のお客様','09000009999')`, [randomUUID(), memberId, offerId]);
    await connection.query(`INSERT INTO tamaya.calendar_day_overrides(store_id,date,status,opens_at,closes_at,note,version,updated_at)
      VALUES('tamaya','2026-12-25','closed',NULL,NULL,'保持する個別の休業日',4,'2026-12-14T01:00:00Z')`);
    await connection.query(`INSERT INTO tamaya.notices(id,store_id,title,body,updated_at,version,last_notified_version)
      VALUES($1,'tamaya','保持するお知らせ','保持する本文','2026-12-14T01:00:00Z',7,7)`, [randomUUID()]);
    expect((await connection.query('SELECT version FROM tamaya.schema_migrations ORDER BY version')).rows.map(row => row.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    return { offerId, memberId };
  }
  async function state() {
    return {
      versions: (await connection.query('SELECT version,applied_at FROM tamaya.schema_migrations ORDER BY version')).rows,
      menu: (await connection.query(`SELECT c.relkind,c.relrowsecurity,c.relforcerowsecurity FROM pg_class c
        JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='tamaya' AND c.relname='menu_layouts'`)).rows,
      columns: (await connection.query(`SELECT column_name,data_type,is_nullable,column_default FROM information_schema.columns
        WHERE table_schema='tamaya' AND table_name='menu_layouts' ORDER BY ordinal_position`)).rows,
    };
  }
  async function preservedData(includeMenu = false) {
    const values: Record<string, unknown> = {};
    for (const table of ['members', 'pickup_offers', 'pickup_reservations', 'notices', 'push_devices', 'push_deliveries', 'calendar_day_overrides', ...(includeMenu ? ['menu_layouts'] : [])]) {
      values[table] = (await connection.query(`SELECT to_jsonb(entry) AS value FROM tamaya.${table} AS entry ORDER BY to_jsonb(entry)::text`)).rows;
    }
    return values;
  }
  async function apply() {
    const result: unknown = await connection.query(bundle);
    const statements = Array.isArray(result) ? result : [result];
    const last = statements.at(-1) as { rows: unknown[] };
    expect(last.rows).toEqual([{ applied_updates: '1, 2, 3, 4, 5, 6, 7, 8, 9, 10', menu_layout_ready: true }]);
  }
  async function rejectWithoutChanges(sql = bundle, expectedMessage?: RegExp) {
    const beforeSchema = await state(), beforeData = await preservedData();
    try {
      await expect(connection.query(sql)).rejects.toMatchObject({ code: 'P0001', ...(expectedMessage ? { message: expect.stringMatching(expectedMessage) } : {}) });
      await expect(connection.query('SELECT 1')).rejects.toMatchObject({ code: '25P02' });
    } finally { await connection.query('ROLLBACK'); }
    expect(await state()).toEqual(beforeSchema);
    expect(await preservedData()).toEqual(beforeData);
  }

  it('applies only update 10 and preserves product versions, reservation snapshots, members and schedules', async () => {
    await legacy(); const before = await preservedData(); await apply();
    expect(await preservedData()).toEqual(before);
    expect((await connection.query('SELECT * FROM tamaya.menu_layouts')).rowCount).toBe(0);
    expect((await state()).menu).toEqual([{ relkind: 'r', relrowsecurity: true, relforcerowsecurity: true }]);
    expect((await connection.query(`SELECT has_table_privilege('tamaya_api','tamaya.menu_layouts','SELECT,INSERT,UPDATE,DELETE') AS allowed`)).rows[0].allowed).toBe(true);
  });

  it('can run again without resetting an already customized menu or any existing data', async () => {
    const { offerId } = await legacy(); await apply();
    await connection.query(`INSERT INTO tamaya.menu_layouts(store_id,layout,version,updated_at) VALUES('tamaya',$1,7,'2026-12-15T01:00:00Z')`,
      [JSON.stringify({ unassignedColumns: 3, sections: [{ id: randomUUID(), title: '保存された分類', description: '保持される説明', columns: 2, offerIds: [offerId] }] })]);
    const beforeSchema = await state(), beforeData = await preservedData(true); await apply();
    expect(await state()).toEqual(beforeSchema); expect(await preservedData(true)).toEqual(beforeData);
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9])('rejects missing update %i before creating menu storage', async version => {
    await legacy(); await connection.query('DELETE FROM tamaya.schema_migrations WHERE version=$1', [version]);
    await rejectWithoutChanges(bundle, /既存の更新1〜9/);
    expect((await state()).menu).toEqual([]);
  });

  it('rejects an unknown migration before creating menu storage', async () => {
    await legacy(); await connection.query('INSERT INTO tamaya.schema_migrations(version) VALUES(11)');
    await rejectWithoutChanges(bundle, /未知の更新番号/); expect((await state()).menu).toEqual([]);
  });

  it('rejects the wrong Firebase project even when a different store has the required project', async () => {
    await legacy('different-project');
    await connection.query("INSERT INTO tamaya.stores(id,firebase_project_id,info) VALUES('other-store','tamayaapp','{}')");
    await rejectWithoutChanges(bundle, /店舗・Firebase/); expect((await state()).menu).toEqual([]);
  });

  it('rejects a missing original store table before any update-10 DDL', async () => {
    await legacy(); await connection.query('ALTER TABLE tamaya.stores RENAME TO original_stores_temporarily_missing');
    await rejectWithoutChanges(bundle, /既存DB/); expect((await state()).menu).toEqual([]);
  });

  it.each([
    ['wrong field type', 'store_id text PRIMARY KEY,layout text NOT NULL,version integer NOT NULL,updated_at timestamptz NOT NULL'],
    ['wrong primary key', `store_id text NOT NULL REFERENCES tamaya.stores(id) ON DELETE CASCADE,
      layout jsonb NOT NULL CHECK(jsonb_typeof(layout)='object'),version integer PRIMARY KEY CHECK(version>=1),updated_at timestamptz NOT NULL`],
    ['wrong foreign-key deletion policy', `store_id text PRIMARY KEY REFERENCES tamaya.stores(id),
      layout jsonb NOT NULL CHECK(jsonb_typeof(layout)='object'),version integer NOT NULL CHECK(version>=1),updated_at timestamptz NOT NULL`],
  ])('rejects malformed partial menu storage (%s) without marking update 10 as applied', async (_name, definition) => {
    await legacy();
    await connection.query(`CREATE TABLE tamaya.menu_layouts(${definition})`);
    await rejectWithoutChanges(bundle, /unexpected schema/);
    expect((await state()).versions.some(row => row.version === 10)).toBe(false);
  });

  it('rolls back the new table and migration marker if a later statement fails inside the owner transaction', async () => {
    await legacy();
    const failing = bundle.replace('\nCOMMIT;', () => "\nDO $$ BEGIN RAISE EXCEPTION 'injected local-only failure'; END $$;\nCOMMIT;");
    expect(failing).not.toBe(bundle);
    await rejectWithoutChanges(failing, /injected local-only failure/);
    expect((await state()).menu).toEqual([]); expect((await state()).versions.some(row => row.version === 10)).toBe(false);
  });
});
