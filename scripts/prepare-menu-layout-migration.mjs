import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withoutOuterTransaction } from './prepare-commerce-migration.mjs';

export const MIGRATION = '010_menu_layout.sql';
export const BUNDLE_PATH = 'deployment/tamaya-1.7.0-database.sql';
const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));

export function buildMenuLayoutMigration(source) {
  if (source?.name !== MIGRATION || typeof source.sql !== 'string' || !source.sql.trim()) {
    throw new Error('更新10のファイルと内容を確認してください。');
  }
  const body = withoutOuterTransaction(source.sql);
  return `-- Tamaya 1.7.0: apply update 10 using the database owner.
-- Obtain and verify a current backup before execution.
-- Generated from server/supabase/${MIGRATION}; do not edit this bundle.
-- SHA256: ${createHash('sha256').update(source.sql).digest('hex')}
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='90s';
DO $tamaya_preflight$
BEGIN
  IF to_regclass('tamaya.stores') IS NULL OR to_regclass('tamaya.schema_migrations') IS NULL THEN
    RAISE EXCEPTION '玉屋の既存DBを確認できません。更新は適用していません。';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='tamaya_api')
    OR NOT EXISTS (SELECT 1 FROM tamaya.stores WHERE id='tamaya' AND firebase_project_id='tamayaapp') THEN
    RAISE EXCEPTION '玉屋の店舗・Firebase・実行用ロールの設定が一致しません。更新は適用していません。';
  END IF;
  IF EXISTS (SELECT 1 FROM generate_series(1,9) AS required(version)
    WHERE NOT EXISTS (SELECT 1 FROM tamaya.schema_migrations m WHERE m.version=required.version))
    OR EXISTS (SELECT 1 FROM tamaya.schema_migrations WHERE version NOT BETWEEN 1 AND 10) THEN
    RAISE EXCEPTION '既存の更新1〜9、または未知の更新番号を確認してください。更新は適用していません。';
  END IF;
END
$tamaya_preflight$;

${body}
COMMIT;

-- This flag describes DB preparation, not deployed code or native installation.
SELECT
  (SELECT string_agg(version::text, ', ' ORDER BY version) FROM tamaya.schema_migrations) AS applied_updates,
  (EXISTS (SELECT 1 FROM tamaya.schema_migrations WHERE version=10)
    AND EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='tamaya' AND c.relname='menu_layouts' AND c.relkind='r' AND c.relrowsecurity AND c.relforcerowsecurity)
    AND (SELECT count(*)=4 FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='menu_layouts'
      AND column_name IN ('store_id','layout','version','updated_at'))) AS menu_layout_ready;
`;
}

export async function prepareMenuLayoutMigration({ root = repositoryRoot, check = false } = {}) {
  const sql = buildMenuLayoutMigration({ name: MIGRATION, sql: await readFile(join(root, 'server/supabase', MIGRATION), 'utf8') });
  const target = join(root, BUNDLE_PATH);
  if (check) {
    if (await readFile(target, 'utf8') !== sql) throw new Error('更新10のSQLが更新元と一致しません。SQLを再生成してください。');
  } else await writeFile(target, sql, 'utf8');
  return { path: target, sql };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  Promise.resolve().then(() => {
    if (args.length > 1 || (args.length === 1 && args[0] !== '--check')) throw new Error('引数は --check のみ指定できます。');
    return prepareMenuLayoutMigration({ check: args[0] === '--check' });
  }).then(result => console.log('更新10のSQLの' + (args[0] === '--check' ? '一致を確認しました: ' : '準備ができました: ') + result.path))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
