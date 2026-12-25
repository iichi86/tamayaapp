import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { BUNDLE_PATH, MIGRATIONS, buildWebAppMigration, prepareWebAppMigration, webAppStoreSnapshot } from '../scripts/prepare-web-app-migration.mjs';
import { withoutOuterTransaction } from '../scripts/prepare-commerce-migration.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const sources = await Promise.all(MIGRATIONS.map(async name => ({ name, sql: await readFile(join(root, 'server/supabase', name), 'utf8') })));
const store = JSON.parse(await readFile(join(root, 'server/config/tamaya.json'), 'utf8'));

test('the prepared Web update matches canonical sources and approved legal snapshots without rewriting the artifact', async () => {
  const before = await readFile(join(root, BUNDLE_PATH), 'utf8');
  assert.equal((await prepareWebAppMigration({ check: true })).sql, before);
  assert.equal(await readFile(join(root, BUNDLE_PATH), 'utf8'), before);
});

test('one cumulative transaction guards the target, applies pending menu/signup/privacy updates in order, and reports only schema preparation', () => {
  const sql = buildWebAppMigration(sources, store);
  assert.equal([...sql.matchAll(/^BEGIN;$/gm)].length, 1); assert.equal([...sql.matchAll(/^COMMIT;$/gm)].length, 1);
  const at = sources.map(source => sql.indexOf(withoutOuterTransaction(source.sql)));
  assert(at[0] > sql.indexOf('$tamaya_web_preflight$;')); assert(at[0] < at[1]); assert(at[1] < at[2]);
  const signup = sql.indexOf("'{signupReward}',"), privacy = sql.indexOf("'{legal,privacyVersion}',");
  assert(at[0] < signup && signup < at[1]); assert(at[1] < privacy && privacy < at[2]);
  assert(sql.includes('IF NOT EXISTS (SELECT 1 FROM tamaya.schema_migrations WHERE version=10) THEN'));
  assert(sql.includes('AND NOT EXISTS (SELECT 1 FROM tamaya.schema_migrations WHERE version=11);'));
  assert(sql.includes('AND NOT EXISTS (SELECT 1 FROM tamaya.schema_migrations WHERE version=12);'));
  assert(sql.includes('generate_series(1,9)')); assert(sql.includes('version NOT BETWEEN 1 AND 12'));
  for (const source of sources) assert(sql.includes(createHash('sha256').update(source.sql).digest('hex')));
  assert(sql.includes(createHash('sha256').update(JSON.stringify(webAppStoreSnapshot(store))).digest('hex')));
  assert(sql.indexOf(' AS web_push_schema_ready') > sql.indexOf('\nCOMMIT;'));
  assert.equal(sql.includes(' AS web_push_ready'), false);
  assert.equal(sql.includes('WEB_PUSH_VAPID_PRIVATE_KEY'), false);
});

test('wrong sources, wrapper boundaries, app identity or draft legal notices cannot generate a Web owner update', () => {
  for (const input of [null, {}, [], sources.slice(1), [...sources].reverse(),
    [sources[0], sources[1], { ...sources[2], sql: '' }],
    [sources[0], sources[1], { ...sources[2], sql: 'BEGIN;\nCOMMIT;\nSELECT 1;\n' }],
    [{ ...sources[0], sql: sources[0].sql.replace('BEGIN;', 'BEGIN;\n-- $tamaya_source_10$') }, ...sources.slice(1)]]) {
    assert.throws(() => buildWebAppMigration(input, store));
  }
  for (const change of [{ id: 'other' }, { signupReward: { enabled: false, version: 'signup-v1' } },
    { legal: { ...store.legal, termsVersion: 'draft' } }, { legal: { ...store.legal, privacyVersion: '2026-12-10-2' } },
    { legal: { ...store.legal, privacyText: 'draft' } }]) assert.throws(() => buildWebAppMigration(sources, { ...store, ...change }));
});
