import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool, type PoolClient } from 'pg';

// Only the explicit test connection may create this private disposable database.
// Owner SQL contains its own transaction and never reads runtime credentials.
const databaseUrl = process.env.TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
const BASE = ['001_initial.sql', '003_staff_confirmed_visits.sql', '004_commerce.sql',
  '005_pickup_contacts.sql', '006_pickup_messages.sql', '007_birthday_rewards.sql',
  '008_pickup_lifecycle.sql', '009_store_updates.sql'];
const DATA = ['members', 'staff', 'stamp_events', 'coupons', 'member_birthdays', 'birthday_coupon_issues',
  'pickup_offers', 'pickup_reservations', 'pickup_messages', 'notices', 'push_devices', 'push_deliveries', 'calendar_day_overrides'];

suite('Tamaya Web owner SQL: cumulative, private, lossless update 9/10/11 through 12', () => {
  const administrative = new Pool({ connectionString: databaseUrl, max: 2 });
  const databaseName = 'tamaya_web_bundle_' + randomUUID().replaceAll('-', '');
  let created = false, isolated: Pool | undefined, connection: PoolClient;
  let bundle: string, signup: string, menu: string, web: string, baseline: string[], approved: Record<string, any>;

  beforeAll(async () => {
    [bundle, signup, menu, web, baseline, approved] = await Promise.all([
      readFile(new URL('../../deployment/tamaya-web-database.sql', import.meta.url), 'utf8'),
      readFile(new URL('../supabase/011_signup_rewards.sql', import.meta.url), 'utf8'),
      readFile(new URL('../supabase/010_menu_layout.sql', import.meta.url), 'utf8'),
      readFile(new URL('../supabase/012_web_push.sql', import.meta.url), 'utf8'),
      Promise.all(BASE.map(name => readFile(new URL('../supabase/' + name, import.meta.url), 'utf8'))),
      readFile(new URL('../config/tamaya.json', import.meta.url), 'utf8').then(JSON.parse),
    ]);
    if (!/^tamaya_web_bundle_[a-f0-9]{32}$/.test(databaseName)) throw new Error('Invalid isolated Web test database name');
    await administrative.query(`CREATE DATABASE "${databaseName}"`); created = true;
    const target = new URL(databaseUrl!); target.pathname = '/' + databaseName;
    isolated = new Pool({ connectionString: target.toString(), max: 2 }); connection = await isolated.connect();
    await connection.query(`DO $$ BEGIN
      IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    END $$;`);
  }, 30_000);
  afterAll(async () => {
    if (connection) { await connection.query('ROLLBACK').catch(() => undefined); connection.release(); }
    await isolated?.end();
    try { if (created) await administrative.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`); }
    finally { await administrative.end(); }
  });

  async function seed(version: 9 | 10 | 11 = 10, project = 'tamayaapp') {
    await connection.query('ROLLBACK'); await connection.query('DROP SCHEMA IF EXISTS tamaya CASCADE');
    for (const source of baseline) await connection.query(source);
    if (version >= 10) await connection.query(menu);
    const info = { ...approved, signupReward: undefined, retainedFixtureField: { original: true },
      legal: { ...approved.legal, termsVersion: '2026-12-10-2', termsText: '以前の正式な利用規約',
        privacyVersion: '2026-12-10-2', privacyText: '以前の正式なプライバシーポリシー' } };
    await connection.query('INSERT INTO tamaya.stores(id,firebase_project_id,info) VALUES($1,$2,$3)', ['tamaya', project, JSON.stringify(info)]);
    await connection.query('INSERT INTO tamaya.stores(id,firebase_project_id,info) VALUES($1,$2,$3)',
      ['other-store', 'tamayaapp', JSON.stringify({ ...info, id: 'other-store', name: '別店舗' })]);
    const active = randomUUID(), zero = randomUUID(), pending = randomUUID(), other = randomUUID();
    for (const [id, store, uid, number, stamps, state] of [
      [active, 'tamaya', 'web-active', '0123456789', 3, 'active'],
      [zero, 'tamaya', 'web-zero', '0123456790', 0, 'active'],
      [pending, 'tamaya', 'web-pending', '0123456791', 4, 'deletion_pending'],
      [other, 'other-store', 'web-other', '0123456789', 2, 'active'],
    ]) await connection.query(`INSERT INTO tamaya.members(id,store_id,uid,number,nickname,stamps,state,terms_version,privacy_version,accepted_at)
      VALUES($1,$2,$3,$4,'Web更新の架空会員',$5,$6,'accepted-old-terms','accepted-old-privacy','2026-12-01T00:00:00Z')`,
      [id, store, uid, number, stamps, state]);
    await connection.query("INSERT INTO tamaya.staff(store_id,uid,role,active) VALUES('tamaya','web-staff','staff',true)");
    await connection.query(`INSERT INTO tamaya.stamp_events(id,store_id,member_id,japan_date,created_at,purchase_amount_yen)
      VALUES($1,'tamaya',$2,'2026-12-01','2026-12-01T01:00:00Z',NULL)`, [randomUUID(), active]);
    const oldCoupon = randomUUID(), birthday = randomUUID();
    for (const [id, policy, benefit, minimum] of [
      [oldCoupon, 'stamp-v1', { kind: 'item', label: '保持する生菓子' }, 0],
      [birthday, 'birthday-v1', { kind: 'yen', value: 300, label: '保持する誕生日クーポン' }, 500],
    ]) await connection.query(`INSERT INTO tamaya.coupons(id,store_id,member_id,issued_at,expires_at,policy_version,benefit,
      eligible_products,combination_rule,redemption_minimum_purchase_yen)
      VALUES($1,'tamaya',$2,'2026-12-01T01:00:00Z','2027-03-01T01:00:00Z',$3,$4,'["生菓子"]','保持する併用条件',$5)`,
      [id, active, policy, JSON.stringify(benefit), minimum]);
    await connection.query(`INSERT INTO tamaya.member_birthdays(store_id,member_id,birth_month,registered_at,accepted_terms_version,accepted_privacy_version)
      VALUES('tamaya',$1,12,'2026-12-01T01:00:00Z','accepted-old-terms','accepted-old-privacy')`, [active]);
    await connection.query(`INSERT INTO tamaya.birthday_coupon_issues(store_id,member_id,issue_year,coupon_id,issued_at)
      VALUES('tamaya',$1,2026,$2,'2026-12-01T01:00:00Z')`, [active, birthday]);
    const offer = randomUUID(), reservation = randomUUID();
    await connection.query(`INSERT INTO tamaya.pickup_offers(id,store_id,name,description,price_yen,published,version,created_at,updated_at)
      VALUES($1,'tamaya','保存するお菓子','保存する説明',300,true,4,'2026-12-01T00:00:00Z','2026-12-01T00:00:00Z')`, [offer]);
    await connection.query(`INSERT INTO tamaya.pickup_reservations(id,store_id,member_id,offer_id,product_name,unit_price_yen,quantity,total_amount_yen,
      desired_pickup_at,status,version,created_at,updated_at,customer_name,customer_phone)
      VALUES($1,'tamaya',$2,$3,'予約時の商品名',300,2,600,'2026-12-25T06:00:00Z','approved',3,
      '2026-12-01T01:00:00Z','2026-12-01T01:00:00Z','保存する架空のお客様','09000007777')`, [reservation, active, offer]);
    await connection.query(`INSERT INTO tamaya.pickup_messages(id,store_id,reservation_id,sequence,sender_uid,sender_role,text,created_at)
      VALUES($1,'tamaya',$2,1,'web-active','customer','保持する架空のメッセージ','2026-12-01T01:00:00Z')`, [randomUUID(), reservation]);
    await connection.query(`INSERT INTO tamaya.calendar_day_overrides(store_id,date,status,opens_at,closes_at,note,version,updated_at)
      VALUES('tamaya','2026-12-25','closed',NULL,NULL,'保持する休業案内',3,'2026-12-01T01:00:00Z')`);
    await connection.query(`INSERT INTO tamaya.notices(id,store_id,title,body,updated_at,version,last_notified_version)
      VALUES($1,'tamaya','保持するお知らせ','保持する本文','2026-12-01T01:00:00Z',4,4)`, [randomUUID()]);
    for (const platform of ['ios', 'android']) {
      const device = randomUUID();
      await connection.query(`INSERT INTO tamaya.push_devices(id,store_id,installation_id,uid,token,platform,booking_updates,marketing,notices,active,created_at,updated_at)
        VALUES($1,'tamaya',$2,'web-active',$3,$4,true,false,true,true,'2026-12-01T01:00:00Z','2026-12-01T01:00:00Z')`,
        [device, randomUUID(), `ExpoPushToken[${platform}-web-owner-fixture]`, platform]);
      await connection.query(`INSERT INTO tamaya.push_deliveries(id,store_id,device_id,recipient_uid,event_key,category,audience,title,body,data,next_attempt_at,created_at,updated_at)
        VALUES($1,'tamaya',$2,'web-active',$3,'booking','member','保持する通知','保持する通知本文','{"fixture":true}',
        '2026-12-01T01:00:00Z','2026-12-01T01:00:00Z','2026-12-01T01:00:00Z')`, [randomUUID(), device, 'owner-web-' + platform]);
    }
    if (version >= 10) await connection.query(`INSERT INTO tamaya.menu_layouts(store_id,layout,version,updated_at)
      VALUES('tamaya',$1,7,'2026-12-01T01:00:00Z')`,
      [JSON.stringify({ unassignedColumns: 3, sections: [{ id: randomUUID(), title: '保存する分類', columns: 2, offerIds: [offer] }] })]);
    if (version >= 11) {
      await connection.query(`UPDATE tamaya.stores SET info=jsonb_set(jsonb_set(jsonb_set(info,'{signupReward}',$1::jsonb),
        '{legal,termsVersion}',$2::jsonb),'{legal,termsText}',$3::jsonb) WHERE id='tamaya'`,
        [JSON.stringify(approved.signupReward), JSON.stringify(approved.legal.termsVersion), JSON.stringify(approved.legal.termsText)]);
      await connection.query(signup);
      await connection.query('UPDATE tamaya.signup_reward_tickets SET used_at=issued_at WHERE member_id=$1', [active]);
    }
    return { active, zero, pending, other };
  }

  async function data(tables = DATA) {
    const output: Record<string, unknown> = {};
    for (const table of tables) output[table] = (await connection.query(`SELECT to_jsonb(entry) AS value FROM tamaya.${table} entry ORDER BY to_jsonb(entry)::text`)).rows;
    return output;
  }
  const stores = async () => (await connection.query('SELECT id,firebase_project_id,info,created_at FROM tamaya.stores ORDER BY id')).rows;
  async function schema() {
    return {
      versions: (await connection.query('SELECT version,applied_at FROM tamaya.schema_migrations ORDER BY version')).rows,
      tables: (await connection.query(`SELECT c.relname,c.relkind,c.relrowsecurity,c.relforcerowsecurity FROM pg_class c
        JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='tamaya' AND c.relkind IN ('r','v') ORDER BY c.relname`)).rows,
      columns: (await connection.query(`SELECT table_name,column_name,data_type,is_nullable,column_default FROM information_schema.columns
        WHERE table_schema='tamaya' ORDER BY table_name,ordinal_position`)).rows,
      constraints: (await connection.query(`SELECT c.relname,k.conname,pg_get_constraintdef(k.oid) AS definition FROM pg_constraint k
        JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='tamaya' ORDER BY c.relname,k.conname`)).rows,
    };
  }
  async function apply(ready = true, privacy = '2026-12-25-1') {
    const result: unknown = await connection.query(bundle), statements = Array.isArray(result) ? result : [result];
    expect((statements.at(-1) as { rows: unknown[] }).rows).toEqual([{
      applied_updates: '1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12', signup_rewards_ready: ready, web_push_schema_ready: true, privacy_version: privacy,
    }]);
  }
  async function rejectWithoutChanges(sql = bundle, message?: RegExp) {
    const beforeSchema = await schema(), beforeData = await data(), beforeStores = await stores();
    await expect(connection.query(sql)).rejects.toMatchObject({ code: 'P0001', ...(message ? { message: expect.stringMatching(message) } : {}) });
    await expect(connection.query('SELECT 1')).rejects.toMatchObject({ code: '25P02' });
    await connection.query('ROLLBACK');
    expect(await schema()).toEqual(beforeSchema); expect(await data()).toEqual(beforeData); expect(await stores()).toEqual(beforeStores);
  }

  it.each([9, 10, 11] as const)('upgrades DB%i to12 while preserving all existing customer, menu and native push data', async version => {
    const ids = await seed(version), before = await data(), beforeStores = await stores();
    const menuBefore = version >= 10 ? await data(['menu_layouts']) : null;
    const grantsBefore = version >= 11 ? await data(['signup_reward_tickets']) : null;
    await apply(); expect(await data()).toEqual(before);
    if (menuBefore) expect(await data(['menu_layouts'])).toEqual(menuBefore);
    if (grantsBefore) expect(await data(['signup_reward_tickets'])).toEqual(grantsBefore);
    const afterStores = await stores(); expect(afterStores[0]).toEqual(beforeStores[0]);
    expect(afterStores[1]).toEqual({ ...beforeStores[1], info: { ...beforeStores[1].info, signupReward: approved.signupReward,
      legal: { ...beforeStores[1].info.legal, termsVersion: approved.legal.termsVersion, termsText: approved.legal.termsText,
        privacyVersion: approved.legal.privacyVersion, privacyText: approved.legal.privacyText } } });
    const grants = (await connection.query('SELECT member_id,used_at FROM tamaya.signup_reward_tickets ORDER BY member_id')).rows;
    expect(grants.map(row => row.member_id).sort()).toEqual([ids.active, ids.zero].sort());
    expect(grants.find(row => row.member_id === ids.active)?.used_at !== null).toBe(version === 11);
    expect((await connection.query('SELECT * FROM tamaya.web_push_subscriptions')).rows).toEqual([]);
    expect((await connection.query(`SELECT has_table_privilege('tamaya_api','tamaya.web_push_subscriptions','SELECT,INSERT,UPDATE,DELETE') AS api,
      has_table_privilege('anon','tamaya.web_push_subscriptions','SELECT') AS anon,
      has_table_privilege('authenticated','tamaya.web_push_subscriptions','SELECT') AS authenticated`)).rows[0])
      .toEqual({ api: true, anon: false, authenticated: false });
  });

  it('reruns preserve used tickets, issue times, web bindings and consents, menus and later intentional legal/program changes', async () => {
    const { active } = await seed(9); await apply();
    await connection.query('UPDATE tamaya.signup_reward_tickets SET used_at=issued_at WHERE member_id=$1', [active]);
    await connection.query(`INSERT INTO tamaya.menu_layouts(store_id,layout,version,updated_at)
      VALUES('tamaya','{"unassignedColumns":2,"sections":[]}',9,'2026-12-25T00:00:00Z')`);
    const device = randomUUID(), binding = randomUUID();
    await connection.query(`INSERT INTO tamaya.push_devices(id,store_id,installation_id,uid,token,platform,booking_updates,marketing,notices,active,created_at,updated_at)
      VALUES($1,'tamaya',$2,'web-active',$3,'web',true,true,false,true,'2026-12-25T00:00:00Z','2026-12-25T00:00:00Z')`,
      [device, randomUUID(), 'web:' + device]);
    await connection.query(`INSERT INTO tamaya.web_push_subscriptions(device_id,subscription,binding_id,created_at)
      VALUES($1,$2,$3,'2026-12-25T00:00:00Z')`, [device, JSON.stringify({ endpoint: 'https://fcm.googleapis.com/fcm/send/owner-web-fixture',
      keys: { p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString('base64url'), auth: Buffer.alloc(16, 2).toString('base64url') } }), binding]);
    await connection.query(`UPDATE tamaya.stores SET info=jsonb_set(jsonb_set(jsonb_set(jsonb_set(info,
      '{signupReward,enabled}','false'),'{legal,termsVersion}','"later-terms"'),'{legal,privacyVersion}','"later-privacy"'),
      '{legal,privacyText}','"保持する後のプライバシー方針"') WHERE id='tamaya'`);
    const tables = [...DATA, 'menu_layouts', 'signup_reward_tickets', 'web_push_subscriptions'];
    const before = await data(tables), beforeStores = await stores(), beforeSchema = await schema(); await apply(false, 'later-privacy');
    expect(await data(tables)).toEqual(before); expect(await stores()).toEqual(beforeStores); expect(await schema()).toEqual(beforeSchema);
  });

  it('first Web preparation preserves a previously paused registration program and its terms', async () => {
    await seed(11);
    await connection.query(`UPDATE tamaya.stores SET info=jsonb_set(jsonb_set(info,'{signupReward,enabled}','false'),
      '{legal,termsText}','"保持する店舗の利用規約本文"') WHERE id='tamaya'`);
    const before = await stores(), grants = await data(['signup_reward_tickets']); await apply(false);
    expect(await data(['signup_reward_tickets'])).toEqual(grants);
    const after = await stores(); expect(after[0]).toEqual(before[0]);
    expect(after[1].info.signupReward).toEqual(before[1].info.signupReward);
    expect(after[1].info.legal.termsText).toEqual(before[1].info.legal.termsText);
    expect(after[1].info.legal.privacyVersion).toBe('2026-12-25-1');
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9])('rejects missing baseline update%i without touching any data or policy', async version => {
    await seed(9); await connection.query('DELETE FROM tamaya.schema_migrations WHERE version=$1', [version]);
    await rejectWithoutChanges(bundle, /既存の更新1〜9/);
  });
  it('rejects unknown13 before any menu, ticket or privacy changes', async () => {
    await seed(9); await connection.query('INSERT INTO tamaya.schema_migrations(version) VALUES(13)');
    await rejectWithoutChanges(bundle, /未知の更新番号/);
  });
  it('rejects the wrong Firebase target even if another store has the right project', async () => {
    await seed(9, 'another-project'); await rejectWithoutChanges(bundle, /店舗・Firebase/);
  });
  it('rejects a mismatched store snapshot identity', async () => {
    await seed(9); await connection.query(`UPDATE tamaya.stores SET info=jsonb_set(info,'{id}','"other-store"') WHERE id='tamaya'`);
    await rejectWithoutChanges(bundle, /店舗・Firebase/);
  });
  it('rejects a missing API role using an isolated catalog fixture instead of dropping cluster roles', async () => {
    await seed(9); await connection.query("CREATE VIEW tamaya.pg_roles AS SELECT * FROM pg_catalog.pg_roles WHERE rolname<>'tamaya_api'");
    await connection.query('SET search_path=tamaya,pg_catalog');
    try { await rejectWithoutChanges(bundle, /店舗・Firebase/); }
    finally { await connection.query('RESET search_path'); }
  });
  it('refuses to recreate a missing applied grant ledger and accidentally redistribute used tickets', async () => {
    await seed(11); await connection.query('DROP TABLE tamaya.signup_reward_tickets');
    await rejectWithoutChanges(bundle, /適用済み更新の保存領域/);
  });
  it.each([
    ['terms', `jsonb_set(info,'{legal,termsVersion}','"unknown-terms"')`],
    ['privacy', `jsonb_set(info,'{legal,privacyVersion}','"unknown-privacy"')`],
    ['a paused unstarted program', `jsonb_set(info,'{signupReward}','{"enabled":false,"version":"signup-v1"}')`],
  ])('rejects %s before a first registration distribution', async (_name, expression) => {
    await seed(9); await connection.query(`UPDATE tamaya.stores SET info=${expression} WHERE id='tamaya'`);
    await rejectWithoutChanges(bundle, /既存規約・登録特典/);
  });
  it('rejects an unapproved privacy notice before first Web preparation of a DB11 store', async () => {
    await seed(11); await connection.query(`UPDATE tamaya.stores SET info=jsonb_set(info,'{legal,privacyVersion}','"unknown-privacy"') WHERE id='tamaya'`);
    await rejectWithoutChanges(bundle, /Web版の既存規約・プライバシーポリシー/);
  });
  it.each([
    ['wrong binding type', (source: string) => source.replace('binding_id uuid NOT NULL', 'binding_id text NOT NULL')],
    ['wrong primary key', (source: string) => source.replace('device_id uuid PRIMARY KEY', 'device_id uuid UNIQUE').replace('binding_id uuid NOT NULL', 'binding_id uuid PRIMARY KEY')],
    ['wrong deletion policy', (source: string) => source.replace('ON DELETE CASCADE', 'ON DELETE SET NULL')],
    ['weakened subscription bounds', (source: string) => source.replace('octet_length(subscription::text)<=8192', 'octet_length(subscription::text)<=16384')],
  ])('rejects partial Web storage (%s) and rolls optional10, signup11 and privacy back atomically', async (_name, change) => {
    await seed(9);
    const table = web.match(/CREATE TABLE IF NOT EXISTS tamaya\.web_push_subscriptions \([\s\S]+?\n\);/)?.[0];
    expect(table).toBeTruthy(); const malformed = change(table!); expect(malformed).not.toBe(table);
    await connection.query(malformed); await rejectWithoutChanges(bundle, /subscription schema|unexpected schema/i);
    expect((await connection.query("SELECT to_regclass('tamaya.signup_reward_tickets') AS tickets,to_regclass('tamaya.menu_layouts') AS menu")).rows[0])
      .toEqual({ tickets: null, menu: null });
  });
  it('a failure after canonical12 rolls every new table, grant, policy and platform change back together', async () => {
    await seed(9);
    const failing = bundle.replace('\nCOMMIT;', () => "\nDO $$ BEGIN RAISE EXCEPTION 'local owner fixture failure'; END $$;\nCOMMIT;");
    expect(failing).not.toBe(bundle); await rejectWithoutChanges(failing, /local owner fixture failure/);
  });
});
