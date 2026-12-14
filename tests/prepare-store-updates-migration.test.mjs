import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { test } from 'node:test';
import { BUNDLE_PATH, MIGRATION, buildStoreUpdatesMigration, prepareStoreUpdatesMigration } from '../scripts/prepare-store-updates-migration.mjs';
import { withoutOuterTransaction } from '../scripts/prepare-commerce-migration.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = { name: MIGRATION, sql: await readFile(join(root, 'server/supabase', MIGRATION), 'utf8') };

test('prepared update 9 exactly matches its canonical migration and does not change in check mode', async () => {
  const before = await readFile(join(root, BUNDLE_PATH), 'utf8');
  assert.equal((await prepareStoreUpdatesMigration({ check: true })).sql, before);
  assert.equal(await readFile(join(root, BUNDLE_PATH), 'utf8'), before);
});

test('one transaction contains the complete canonical update after the target preflight', () => {
  const sql = buildStoreUpdatesMigration(source);
  assert.equal([...sql.matchAll(/^BEGIN;$/gm)].length, 1);
  assert.equal([...sql.matchAll(/^COMMIT;$/gm)].length, 1);
  const at = sql.indexOf(withoutOuterTransaction(source.sql));
  assert.ok(at > sql.indexOf('$tamaya_preflight$;'));
  assert.ok(at < sql.indexOf('\nCOMMIT;'));
  assert.ok(sql.indexOf(' AS applied_updates') > sql.indexOf('\nCOMMIT;'));
  assert.ok(sql.includes(createHash('sha256').update(source.sql).digest('hex')));
});

test('missing, unexpected or ambiguous sources never generate an owner update', () => {
  for (const input of [null, {}, { ...source, name: '008_pickup_lifecycle.sql' }, { ...source, sql: '' },
    { ...source, sql: 'BEGIN;\nCOMMIT;\nSELECT 1;\n' }]) {
    assert.throws(() => buildStoreUpdatesMigration(input));
  }
});
