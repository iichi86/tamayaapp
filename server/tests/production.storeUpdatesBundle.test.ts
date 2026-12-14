import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';

// The exact owner SQL contains its own BEGIN/COMMIT. Give it a private database
// inside the explicitly supplied disposable PostgreSQL instance, never another
// suite's schema. These tests do not read the app's runtime DB configuration.
const databaseUrl = process.env.TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
const LEGACY_MIGRATIONS = ['001_initial.sql', '003_staff_confirmed_visits.sql', '004_commerce.sql',
  '005_pickup_contacts.sql', '006_pickup_messages.sql', '007_birthday_rewards.sql', '008_pickup_lifecycle.sql'];

suite('Tamaya 1.6.0 owner update SQL (exact bundle, preflight and atomic rollback)', () => {
  const administrative = new Pool({ connectionString: databaseUrl, max: 2 });
  const databaseName = 'tamaya_store_updates_' + randomUUID().replaceAll('-', '');
  let databaseCreated = false;
  let isolated: Pool | undefined;
  let connection: PoolClient;
  let bundle: string;
  let legacySources: string[];

  beforeAll(async () => {
    bundle = await readFile(new URL('../../deployment/tamaya-1.6.0-database.sql', import.meta.url), 'utf8');
    legacySources = await Promise.all(LEGACY_MIGRATIONS.map(name => readFile(new URL('../supabase/' + name, import.meta.url), 'utf8')));
    if (!/^tamaya_store_updates_[a-f0-9]{32}$/.test(databaseName)) throw new Error('Invalid isolated update-test database name');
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
    // This schema belongs only to the random database created above.
    await connection.query('DROP SCHEMA IF EXISTS tamaya CASCADE');
    for (const source of legacySources) await connection.query(source);
    await connection.query('INSERT INTO tamaya.stores(id,firebase_project_id,info) VALUES($1,$2,$3)',
      ['tamaya', projectId, JSON.stringify({ id: 'tamaya', name: '更新SQLだけの架空店舗' })]);
    const noticeId = randomUUID(), deviceId = randomUUID(), memberId = randomUUID(), deliveryId = randomUUID();
    await connection.query(`INSERT INTO tamaya.notices(id,store_id,title,body,updated_at)
      VALUES($1,'tamaya','既存のお知らせ','保持される本文','2026-12-13T01:00:00Z')`, [noticeId]);
    await connection.query(`INSERT INTO tamaya.members(id,store_id,uid,number,nickname,stamps,terms_version,privacy_version,accepted_at)
      VALUES($1,'tamaya','bundle-member','0123456789','架空の会員',3,'existing-terms','existing-privacy','2026-12-01T01:00:00Z')`, [memberId]);
    await connection.query(`INSERT INTO tamaya.push_devices(id,store_id,installation_id,uid,token,platform,booking_updates,marketing,active,created_at,updated_at)
      VALUES($1,'tamaya',$2,'bundle-member','ExpoPushToken[local-owner-bundle-test]','ios',true,false,true,'2026-12-01T01:00:00Z','2026-12-01T01:00:00Z')`, [deviceId, randomUUID()]);
    await connection.query(`INSERT INTO tamaya.push_deliveries(id,store_id,device_id,recipient_uid,event_key,category,audience,title,body,data,next_attempt_at,created_at,updated_at)
      VALUES($1,'tamaya',$2,'bundle-member','legacy-bundle-event','booking','member','既存の取り置き通知','既存の本文','{}','2026-12-01T01:00:00Z','2026-12-01T01:00:00Z','2026-12-01T01:00:00Z')`, [deliveryId, deviceId]);
    expect((await connection.query('SELECT version FROM tamaya.schema_migrations ORDER BY version')).rows.map(row => row.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    return { noticeId, deviceId, memberId, deliveryId };
  }

  async function schemaState() {
    return {
      versions: (await connection.query('SELECT version,applied_at FROM tamaya.schema_migrations ORDER BY version')).rows,
      calendar: (await connection.query("SELECT to_regclass('tamaya.calendar_day_overrides')::text AS name")).rows[0].name,
      fields: (await connection.query(`SELECT table_name,column_name,data_type,column_default,is_nullable
        FROM information_schema.columns WHERE table_schema='tamaya'
        AND ((table_name='notices' AND column_name IN ('version','last_notified_version'))
          OR (table_name='push_devices' AND column_name='notices')) ORDER BY table_name,column_name`)).rows,
      categoryCheck: (await connection.query(`SELECT pg_get_constraintdef(c.oid) AS definition
        FROM pg_constraint c WHERE c.conrelid='tamaya.push_deliveries'::regclass
        AND c.conname='push_deliveries_category_check'`)).rows,
    };
  }
  async function preservedData(includeCalendar = false) {
    const values: Record<string, unknown> = {};
    for (const table of ['members', 'notices', 'push_devices', 'push_deliveries', ...(includeCalendar ? ['calendar_day_overrides'] : [])]) {
      values[table] = (await connection.query(`SELECT to_jsonb(entry) AS value FROM tamaya.${table} AS entry ORDER BY to_jsonb(entry)::text`)).rows;
    }
    return values;
  }
  async function apply() {
    const result: unknown = await connection.query(bundle);
    const statements = Array.isArray(result) ? result : [result];
    const last = statements.at(-1) as { rows: unknown[] };
    expect(last.rows).toEqual([{ applied_updates: '1, 2, 3, 4, 5, 6, 7, 8, 9', calendar_ready: true, notice_push_tables_ready: true }]);
  }
  async function rejectWithoutChanges(expectedCode = 'P0001', expectedMessage?: RegExp) {
    const schema = await schemaState(), data = await preservedData();
    try {
      await expect(connection.query(bundle)).rejects.toMatchObject({ code: expectedCode, ...(expectedMessage ? { message: expect.stringMatching(expectedMessage) } : {}) });
      // The same connection remains in the failed owner transaction until the
      // explicit rollback. A different pool connection could mask that fact.
      await expect(connection.query('SELECT 1')).rejects.toMatchObject({ code: '25P02' });
    } finally { await connection.query('ROLLBACK'); }
    expect(await schemaState()).toEqual(schema);
    expect(await preservedData()).toEqual(data);
  }

  it('applies the exact owner bundle to updates 1–8 and preserves existing members, notices and notification choices', async () => {
    const f = await legacy();
    const before = await preservedData();
    await apply();
    expect((await connection.query('SELECT stamps FROM tamaya.members WHERE id=$1', [f.memberId])).rows[0].stamps).toBe(3);
    expect((await connection.query('SELECT title,body,version,last_notified_version FROM tamaya.notices WHERE id=$1', [f.noticeId])).rows[0])
      .toEqual({ title: '既存のお知らせ', body: '保持される本文', version: 1, last_notified_version: 0 });
    expect((await connection.query('SELECT booking_updates,marketing,notices,active FROM tamaya.push_devices WHERE id=$1', [f.deviceId])).rows[0])
      .toEqual({ booking_updates: true, marketing: false, notices: false, active: true });
    const after = await preservedData();
    expect(after.members).toEqual(before.members); expect(after.push_deliveries).toEqual(before.push_deliveries);
    expect((await connection.query('SELECT * FROM tamaya.calendar_day_overrides')).rowCount).toBe(0);
  });

  it('can run again without resetting calendar overrides, notice revisions, opt-ins or queued deliveries', async () => {
    const f = await legacy(); await apply();
    await connection.query('UPDATE tamaya.notices SET version=7,last_notified_version=7 WHERE id=$1', [f.noticeId]);
    await connection.query('UPDATE tamaya.push_devices SET booking_updates=false,marketing=true,notices=true WHERE id=$1', [f.deviceId]);
    await connection.query(`INSERT INTO tamaya.calendar_day_overrides(store_id,date,status,opens_at,closes_at,note,version,updated_at)
      VALUES('tamaya','2026-12-25','closed',NULL,NULL,'個別の休業日',4,'2026-12-14T01:00:00Z')`);
    await connection.query(`INSERT INTO tamaya.push_deliveries(id,store_id,device_id,recipient_uid,event_key,category,audience,title,body,data,next_attempt_at,created_at,updated_at)
      VALUES($1,'tamaya',$2,'bundle-member',$3,'notices','member','公開したお知らせ','通知本文',$4,'2026-12-14T01:00:00Z','2026-12-14T01:00:00Z','2026-12-14T01:00:00Z')`,
    [randomUUID(), f.deviceId, `notice:${f.noticeId}:7`, JSON.stringify({ type: 'notice', storeId: 'tamaya', noticeId: f.noticeId, eventId: `notice:${f.noticeId}:7`, noticeVersion: '7' })]);
    const beforeSchema = await schemaState(), beforeData = await preservedData(true);
    await apply();
    expect(await schemaState()).toEqual(beforeSchema);
    expect(await preservedData(true)).toEqual(beforeData);
  });

  it('rejects the wrong Firebase project before adding update-9 tables or columns', async () => {
    await legacy('different-project');
    // A different store with the right project must not satisfy Tamaya's check.
    await connection.query("INSERT INTO tamaya.stores(id,firebase_project_id,info) VALUES('other-store','tamayaapp','{}')");
    await rejectWithoutChanges('P0001', /店舗・Firebase/);
    expect((await schemaState()).fields).toEqual([]);
    expect((await schemaState()).calendar).toBeNull();
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])('rejects a missing required update %i without applying any update-9 DDL', async version => {
    await legacy(); await connection.query('DELETE FROM tamaya.schema_migrations WHERE version=$1', [version]);
    await rejectWithoutChanges('P0001', /既存の更新1〜8/);
    const state = await schemaState(); expect(state.calendar).toBeNull(); expect(state.fields).toEqual([]);
    expect(state.versions.some(row => row.version === 9)).toBe(false);
  });

  it('rejects an unknown update number before adding update-9 tables or columns', async () => {
    await legacy(); await connection.query('INSERT INTO tamaya.schema_migrations(version) VALUES(10)');
    await rejectWithoutChanges('P0001', /未知の更新番号/);
    const state = await schemaState(); expect(state.calendar).toBeNull(); expect(state.fields).toEqual([]);
  });

  it('rejects a missing original store table before running the additive migration', async () => {
    await legacy(); await connection.query('ALTER TABLE tamaya.stores RENAME TO original_stores_temporarily_missing');
    await rejectWithoutChanges('P0001', /既存DB/);
    expect((await schemaState()).calendar).toBeNull(); expect((await schemaState()).fields).toEqual([]);
  });

  it('rolls back earlier column additions when an unexpected existing value fails a later migration constraint', async () => {
    const f = await legacy();
    // Deliberately malformed partial preparation, confined to this test DB.
    // The owner bundle must roll back its newly added last_notified_version too.
    await connection.query('ALTER TABLE tamaya.notices ADD COLUMN version integer NOT NULL DEFAULT -1');
    await rejectWithoutChanges('23514');
    expect((await connection.query('SELECT version FROM tamaya.notices WHERE id=$1', [f.noticeId])).rows[0].version).toBe(-1);
    const state = await schemaState(); expect(state.fields.map(row => row.column_name)).toEqual(['version']);
    expect(state.calendar).toBeNull(); expect(state.versions.some(row => row.version === 9)).toBe(false);
  });
});
