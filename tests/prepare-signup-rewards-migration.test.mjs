import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { BUNDLE_PATH, MIGRATIONS, buildSignupRewardsMigration, prepareSignupRewardsMigration, signupStoreSnapshot } from '../scripts/prepare-signup-rewards-migration.mjs';
import { withoutOuterTransaction } from '../scripts/prepare-commerce-migration.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const sources = await Promise.all(MIGRATIONS.map(async name => ({ name, sql: await readFile(join(root, 'server/supabase', name), 'utf8') })));
const store = JSON.parse(await readFile(join(root, 'server/config/tamaya.json'), 'utf8'));

test('prepared update 11 exactly matches canonical migration and the approved policy snapshot', async () => {
  const before = await readFile(join(root, BUNDLE_PATH), 'utf8');
  assert.equal((await prepareSignupRewardsMigration({ check: true })).sql, before);
  assert.equal(await readFile(join(root, BUNDLE_PATH), 'utf8'), before);
});

test('one transaction validates the target, activates only the signup policy/terms, then includes the complete canonical update', () => {
  const sql = buildSignupRewardsMigration(sources, store);
  assert.equal([...sql.matchAll(/^BEGIN;$/gm)].length, 1);
  assert.equal([...sql.matchAll(/^COMMIT;$/gm)].length, 1);
  const at = sql.indexOf(withoutOuterTransaction(sources[1].sql));
  assert(at > sql.indexOf('$tamaya_preflight$;'));
  assert(sql.indexOf('UPDATE tamaya.stores SET info=') < at);
  assert(at < sql.indexOf('\nCOMMIT;'));
  assert(sql.indexOf(' AS applied_updates') > sql.indexOf('\nCOMMIT;'));
  for (const source of sources) assert(sql.includes(createHash('sha256').update(source.sql).digest('hex')));
  assert(sql.indexOf(withoutOuterTransaction(sources[0].sql)) < sql.indexOf('UPDATE tamaya.stores SET info='));
  assert(sql.includes('IF NOT EXISTS (SELECT 1 FROM tamaya.schema_migrations WHERE version=10) THEN'));
  assert(sql.includes(createHash('sha256').update(JSON.stringify(signupStoreSnapshot(store))).digest('hex')));
  assert(sql.includes('generate_series(1,9)'));
  assert.equal(sql.includes("'{legal,privacyText}'"), false);
  assert.equal(sql.includes("'{reward}'"), false);
});

test('unexpected sources, stores or unapproved signup/terms snapshots cannot generate an owner update', () => {
  for (const input of [null, {}, [], sources.slice(1), [...sources].reverse(),
    [sources[0], { ...sources[1], sql: '' }], [sources[0], { ...sources[1], sql: 'BEGIN;\nCOMMIT;\nSELECT 1;\n' }]]) {
    assert.throws(() => buildSignupRewardsMigration(input, store));
  }
  for (const changed of [{ id: 'other' }, { signupReward: { enabled: false, version: 'signup-v1' } },
    { signupReward: { enabled: true, version: 'other' } }, { legal: { ...store.legal, termsVersion: 'draft' } }]) {
    assert.throws(() => buildSignupRewardsMigration(sources, { ...store, ...changed }));
  }
});
