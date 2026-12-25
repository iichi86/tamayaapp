import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withoutOuterTransaction } from './prepare-commerce-migration.mjs';
import { signupStoreSnapshot } from './prepare-signup-rewards-migration.mjs';

export const MIGRATIONS = ['010_menu_layout.sql', '011_signup_rewards.sql', '012_web_push.sql'];
export const BUNDLE_PATH = 'deployment/tamaya-web-database.sql';
const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));
const quote = value => `'${value.replaceAll("'", "''")}'`;
const digest = value => createHash('sha256').update(value).digest('hex');

export function webAppStoreSnapshot(store) {
  const signup = signupStoreSnapshot(store);
  if (store.legal.privacyVersion !== '2026-12-25-1' || typeof store.legal.privacyText !== 'string'
    || !['Web版', 'ブラウザ通知', '購読', 'ログアウト', 'カメラ'].every(text => store.legal.privacyText.includes(text))) {
    throw new Error('玉屋Web版の正式なプライバシーポリシーを確認してください。');
  }
  return { ...signup, privacyVersion: store.legal.privacyVersion, privacyText: store.legal.privacyText };
}

export function buildWebAppMigration(sources, store) {
  if (!Array.isArray(sources) || sources.length !== MIGRATIONS.length
    || sources.some((source, index) => source?.name !== MIGRATIONS[index] || typeof source.sql !== 'string' || !source.sql.trim())) {
    throw new Error('更新10・11・12のファイル・順序・内容を確認してください。');
  }
  const bodies = sources.map(source => withoutOuterTransaction(source.sql)), snapshot = webAppStoreSnapshot(store);
  if (bodies[0].includes('$tamaya_source_10$')) throw new Error('更新10のSQL境界を確認してください。');
  return `-- Tamaya Web app: apply missing update 10, then canonical 11 and 12 using the database owner.
-- Obtain and verify a fresh backup before execution. No public web deployment or delivery is performed here.
-- Generated from server/supabase updates 10, 11 and 12; do not edit this bundle.
${sources.map(source => '-- ' + source.name + ' SHA256: ' + digest(source.sql)).join('\n')}
-- Approved store/legal snapshot SHA256: ${digest(JSON.stringify(snapshot))}
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='90s';
DO $tamaya_web_preflight$
BEGIN
  IF to_regclass('tamaya.stores') IS NULL OR to_regclass('tamaya.schema_migrations') IS NULL
    OR to_regclass('tamaya.members') IS NULL OR to_regclass('tamaya.deletion_jobs') IS NULL
    OR to_regclass('tamaya.push_devices') IS NULL OR to_regclass('tamaya.push_deliveries') IS NULL THEN
    RAISE EXCEPTION '玉屋の既存DBを確認できません。更新は適用していません。';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='tamaya_api')
    OR NOT EXISTS (SELECT 1 FROM tamaya.stores WHERE id='tamaya' AND firebase_project_id='tamayaapp' AND info->>'id'='tamaya') THEN
    RAISE EXCEPTION '玉屋の店舗・Firebase・実行用ロールの設定が一致しません。更新は適用していません。';
  END IF;
  IF EXISTS (SELECT 1 FROM generate_series(1,9) AS required(version)
    WHERE NOT EXISTS (SELECT 1 FROM tamaya.schema_migrations m WHERE m.version=required.version))
    OR EXISTS (SELECT 1 FROM tamaya.schema_migrations WHERE version NOT BETWEEN 1 AND 12) THEN
    RAISE EXCEPTION '既存の更新1〜9、または未知の更新番号を確認してください。更新は適用していません。';
  END IF;
  IF (EXISTS(SELECT 1 FROM tamaya.schema_migrations WHERE version=10) AND to_regclass('tamaya.menu_layouts') IS NULL)
    OR (EXISTS(SELECT 1 FROM tamaya.schema_migrations WHERE version=11) AND to_regclass('tamaya.signup_reward_tickets') IS NULL)
    OR (EXISTS(SELECT 1 FROM tamaya.schema_migrations WHERE version=12) AND to_regclass('tamaya.web_push_subscriptions') IS NULL) THEN
    RAISE EXCEPTION '適用済み更新の保存領域を確認できません。バックアップと設定を確認してください。更新は適用していません。';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM tamaya.schema_migrations WHERE version=11) AND NOT EXISTS (
    SELECT 1 FROM tamaya.stores WHERE id='tamaya'
      AND jsonb_typeof(info->'legal')='object'
      AND info#>>'{legal,termsVersion}' IN ('2026-12-10-2','2026-12-22-1')
      AND info#>>'{legal,privacyVersion}' IN ('2026-12-10-2','2026-12-25-1')
      AND info#>'{reward,operationsEnabled}'='true'::jsonb
      AND jsonb_typeof(info#>'{reward,combinationRule}')='string'
      AND length(btrim(info#>>'{reward,combinationRule}'))>0
      AND (NOT info ? 'signupReward' OR info->'signupReward'='null'::jsonb
        OR info->'signupReward'=${quote(JSON.stringify(snapshot.signupReward))}::jsonb)
  ) THEN
    RAISE EXCEPTION '玉屋の既存規約・登録特典の設定を確認してください。更新は適用していません。';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM tamaya.schema_migrations WHERE version=12) AND NOT EXISTS (
    SELECT 1 FROM tamaya.stores WHERE id='tamaya'
      AND jsonb_typeof(info->'legal')='object'
      AND info#>>'{legal,termsVersion}' IN ('2026-12-10-2','2026-12-22-1')
      AND info#>>'{legal,privacyVersion}' IN ('2026-12-10-2','2026-12-25-1')
  ) THEN
    RAISE EXCEPTION '玉屋Web版の既存規約・プライバシーポリシーを確認してください。更新は適用していません。';
  END IF;
END
$tamaya_web_preflight$;

-- A completed menu update is not rerun, preserving its existing policies and custom layouts.
DO $tamaya_apply_10$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM tamaya.schema_migrations WHERE version=10) THEN
    EXECUTE $tamaya_source_10$
${bodies[0]}
$tamaya_source_10$;
  END IF;
END
$tamaya_apply_10$;

-- Activate only a never-applied approved signup program. Existing pauses are preserved.
UPDATE tamaya.stores SET info=jsonb_set(jsonb_set(jsonb_set(info,
  '{signupReward}',${quote(JSON.stringify(snapshot.signupReward))}::jsonb,true),
  '{legal,termsVersion}',to_jsonb(${quote(snapshot.termsVersion)}::text),true),
  '{legal,termsText}',to_jsonb(${quote(snapshot.termsText)}::text),true)
WHERE id='tamaya' AND firebase_project_id='tamayaapp'
  AND NOT EXISTS (SELECT 1 FROM tamaya.schema_migrations WHERE version=11);

${bodies[1]}

-- Update the approved Web privacy notice once; do not reset later intentional legal changes.
UPDATE tamaya.stores SET info=jsonb_set(jsonb_set(info,
  '{legal,privacyVersion}',to_jsonb(${quote(snapshot.privacyVersion)}::text),true),
  '{legal,privacyText}',to_jsonb(${quote(snapshot.privacyText)}::text),true)
WHERE id='tamaya' AND firebase_project_id='tamayaapp'
  AND NOT EXISTS (SELECT 1 FROM tamaya.schema_migrations WHERE version=12);

${bodies[2]}
COMMIT;

-- These are database-preparation flags, not proof of browser installation, VAPID setup or notification delivery.
SELECT
  (SELECT string_agg(version::text, ', ' ORDER BY version) FROM tamaya.schema_migrations) AS applied_updates,
  (EXISTS(SELECT 1 FROM tamaya.schema_migrations WHERE version=11)
    AND to_regclass('tamaya.signup_reward_tickets') IS NOT NULL
    AND EXISTS(SELECT 1 FROM tamaya.stores WHERE id='tamaya' AND firebase_project_id='tamayaapp'
      AND info->'signupReward'=${quote(JSON.stringify(snapshot.signupReward))}::jsonb
      AND info#>'{reward,operationsEnabled}'='true'::jsonb
      AND jsonb_typeof(info#>'{reward,combinationRule}')='string' AND length(btrim(info#>>'{reward,combinationRule}'))>0)) AS signup_rewards_ready,
  (EXISTS(SELECT 1 FROM tamaya.schema_migrations WHERE version=12)
    AND to_regclass('tamaya.web_push_subscriptions') IS NOT NULL
    AND (SELECT count(*)=4 FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='web_push_subscriptions' AND is_nullable='NO'
      AND ((column_name IN ('device_id','binding_id') AND data_type='uuid') OR (column_name='subscription' AND data_type='jsonb')
        OR (column_name='created_at' AND data_type='timestamp with time zone')))
    AND EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='tamaya' AND c.relname='web_push_subscriptions' AND c.relrowsecurity AND c.relforcerowsecurity)) AS web_push_schema_ready,
  (SELECT info#>>'{legal,privacyVersion}' FROM tamaya.stores WHERE id='tamaya') AS privacy_version;
`;
}

export async function prepareWebAppMigration({ root = repositoryRoot, check = false } = {}) {
  const [sources, store] = await Promise.all([
    Promise.all(MIGRATIONS.map(async name => ({ name, sql: await readFile(join(root, 'server/supabase', name), 'utf8') }))),
    readFile(join(root, 'server/config/tamaya.json'), 'utf8'),
  ]);
  const sql = buildWebAppMigration(sources, JSON.parse(store)), target = join(root, BUNDLE_PATH);
  if (check) {
    if (await readFile(target, 'utf8') !== sql) throw new Error('Web版のSQLが更新元・正式な店舗設定と一致しません。再生成してください。');
  } else await writeFile(target, sql, 'utf8');
  return { path: target, sql };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  Promise.resolve().then(() => {
    if (args.length > 1 || (args.length === 1 && args[0] !== '--check')) throw new Error('引数は --check のみ指定できます。');
    return prepareWebAppMigration({ check: args[0] === '--check' });
  }).then(result => console.log('Web版更新SQLの' + (args[0] === '--check' ? '一致を確認しました: ' : '準備ができました: ') + result.path))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
