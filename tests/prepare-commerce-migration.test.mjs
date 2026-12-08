import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { test } from 'node:test';
import { BUNDLE_PATH, MIGRATIONS, buildCommerceMigrationBundle, prepareCommerceMigration, withoutOuterTransaction } from '../scripts/prepare-commerce-migration.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const sources = await Promise.all(MIGRATIONS.map(async name => ({
  name, sql: await readFile(join(root, 'server/supabase', name), 'utf8'),
})));

test('the prepared owner SQL remains identical to canonical updates 4, 5 and 6', async () => {
  const before = await readFile(join(root, BUNDLE_PATH), 'utf8');
  const result = await prepareCommerceMigration({ check: true });
  assert.equal(result.sql, before);
  assert.equal(await readFile(join(root, BUNDLE_PATH), 'utf8'), before);
});

test('one outer transaction contains the complete unchanged migration bodies in order', () => {
  const result = buildCommerceMigrationBundle(sources);
  assert.equal([...result.matchAll(/^BEGIN;$/gm)].length, 1);
  assert.equal([...result.matchAll(/^COMMIT;$/gm)].length, 1);
  let previous = result.indexOf('$tamaya_preflight$;');
  for (const { name, sql } of sources) {
    const body = withoutOuterTransaction(sql);
    const index = result.indexOf(body, previous);
    assert.ok(index > previous, name);
    assert.ok(index < result.indexOf('\nCOMMIT;'));
    previous = index;
  }
  assert.ok(result.indexOf(' AS applied_updates') > result.indexOf('\nCOMMIT;'));
});

test('removing wrappers preserves comments and nested function transactions byte for byte', () => {
  const prefix = '-- fixture\r\n';
  const body = 'CREATE FUNCTION sample() RETURNS void AS $$\r\nBEGIN\r\n  PERFORM 1;\r\nEND $$ LANGUAGE plpgsql;\r\n';
  assert.equal(withoutOuterTransaction(prefix + 'BEGIN;\r\n' + body + 'COMMIT;\r\n'), prefix + body);
});

test('ambiguous or missing wrappers and statements outside the transaction stop generation', () => {
  for (const sql of ['SELECT 1;\n', 'COMMIT;\nBEGIN;\n', 'BEGIN;\nBEGIN;\nCOMMIT;\n',
    'BEGIN;\nCOMMIT;\nCOMMIT;\n', 'SELECT 1;\nBEGIN;\nCOMMIT;\n', 'BEGIN;\nCOMMIT;\nSELECT 1;\n']) {
    assert.throws(() => withoutOuterTransaction(sql), /トランザクション境界/);
  }
});

test('missing, reordered or unexpected migration sources cannot produce an owner bundle', () => {
  for (const invalid of [[], sources.slice(1), [...sources].reverse(), [{ ...sources[0], name: '../other.sql' }, ...sources.slice(1)]]) {
    assert.throws(() => buildCommerceMigrationBundle(invalid), /更新4・5・6/);
  }
});
