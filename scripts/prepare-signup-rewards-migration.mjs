import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withoutOuterTransaction } from './prepare-commerce-migration.mjs';

export const MIGRATION = '011_signup_rewards.sql';
export const MIGRATIONS = ['010_menu_layout.sql', MIGRATION];
export const BUNDLE_PATH = 'deployment/tamaya-1.8.0-database.sql';
const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));
const quote = value => `'${value.replaceAll("'", "''")}'`;

export function signupStoreSnapshot(store) {
  if (store?.id !== 'tamaya' || store.signupReward?.enabled !== true || store.signupReward?.version !== 'signup-v1'
    || store.legal?.termsVersion !== '2026-12-22-1' || !['2026-12-10-2', '2026-12-25-1'].includes(store.legal?.privacyVersion)
    || typeof store.legal.termsText !== 'string' || !['100円', '500円', '有効期限'].every(text => store.legal.termsText.includes(text))) {
    throw new Error('玉屋の登録特典・正式な利用規約を確認してください。');
  }
  return { signupReward: { enabled: true, version: 'signup-v1' },
    termsVersion: store.legal.termsVersion, termsText: store.legal.termsText };
}

export function buildSignupRewardsMigration(sources, store) {
  if (!Array.isArray(sources) || sources.length !== MIGRATIONS.length
    || sources.some((source, index) => source?.name !== MIGRATIONS[index] || typeof source.sql !== 'string' || !source.sql.trim())) {
    throw new Error('更新10・11のファイル・順序・内容を確認してください。');
  }
  const bodies = sources.map(source => withoutOuterTransaction(source.sql)), snapshot = signupStoreSnapshot(store);
  if (bodies[0].includes('$tamaya_source_10$')) throw new Error('更新10のSQL境界を確認してください。');
  const snapshotJson = JSON.stringify(snapshot);
  return `-- Tamaya 1.8.0: apply missing update 10, then update 11 using the database owner.
-- Obtain and verify a current backup before execution.
-- Generated from server/supabase updates 10 and 11; do not edit this bundle.
${sources.map(source => '-- ' + source.name + ' SHA256: ' + createHash('sha256').update(source.sql).digest('hex')).join('\n')}
-- Approved store snapshot SHA256: ${createHash('sha256').update(snapshotJson).digest('hex')}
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
    OR EXISTS (SELECT 1 FROM tamaya.schema_migrations WHERE version NOT BETWEEN 1 AND 11) THEN
    RAISE EXCEPTION '既存の更新1〜9、または未知の更新番号を確認してください。更新は適用していません。';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM tamaya.schema_migrations WHERE version=11) AND NOT EXISTS (
    SELECT 1 FROM tamaya.stores WHERE id='tamaya'
      AND jsonb_typeof(info->'legal')='object'
      AND info->'legal'->>'termsVersion' IN ('2026-12-10-2','2026-12-22-1')
      AND info->'legal'->>'privacyVersion'='2026-12-10-2'
      AND info#>'{reward,operationsEnabled}'='true'::jsonb
      AND jsonb_typeof(info#>'{reward,combinationRule}')='string'
      AND length(btrim(info#>>'{reward,combinationRule}'))>0
      AND (NOT info ? 'signupReward' OR info->'signupReward'='null'::jsonb
        OR info->'signupReward'=${quote(JSON.stringify(snapshot.signupReward))}::jsonb)
  ) THEN
    RAISE EXCEPTION '玉屋の既存規約・登録特典の設定を確認してください。更新は適用していません。';
  END IF;
END
$tamaya_preflight$;

-- Update 10 is included only for stores that have not yet applied it.
-- Existing menu layouts and their policies are never reset on reruns.
DO $tamaya_apply_10$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM tamaya.schema_migrations WHERE version=10) THEN
    EXECUTE $tamaya_source_10$
${bodies[0]}
$tamaya_source_10$;
  END IF;
END
$tamaya_apply_10$;

-- Activate the approved program before the canonical one-time backfill.
-- On reruns, preserve later intentional program/terms changes.
UPDATE tamaya.stores SET info=jsonb_set(jsonb_set(jsonb_set(info,
  '{signupReward}',${quote(JSON.stringify(snapshot.signupReward))}::jsonb,true),
  '{legal,termsVersion}',to_jsonb(${quote(snapshot.termsVersion)}::text),true),
  '{legal,termsText}',to_jsonb(${quote(snapshot.termsText)}::text),true)
WHERE id='tamaya' AND firebase_project_id='tamayaapp'
  AND NOT EXISTS (SELECT 1 FROM tamaya.schema_migrations WHERE version=11);

${bodies[1]}
COMMIT;

-- DB preparation is separate from deployed native clients and delivery.
SELECT
  (SELECT string_agg(version::text, ', ' ORDER BY version) FROM tamaya.schema_migrations) AS applied_updates,
  (EXISTS (SELECT 1 FROM tamaya.schema_migrations WHERE version=11)
    AND EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='tamaya' AND c.relname='signup_reward_tickets' AND c.relkind='r' AND c.relrowsecurity AND c.relforcerowsecurity)
    AND (SELECT count(*)=11 FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='signup_reward_tickets'
      AND ((column_name IN ('id','store_id','combination_rule','policy_version') AND data_type='text' AND is_nullable='NO')
        OR (column_name='member_id' AND data_type='uuid' AND is_nullable='YES')
        OR (column_name='issued_at' AND data_type='timestamp with time zone' AND is_nullable='NO')
        OR (column_name='used_at' AND data_type='timestamp with time zone' AND is_nullable='YES')
        OR (column_name IN ('benefit','eligible_products') AND data_type='jsonb' AND is_nullable='NO')
        OR (column_name='redemption_minimum_purchase_yen' AND data_type='integer' AND is_nullable='NO')
        OR (column_name='used_purchase_amount_yen' AND data_type='integer' AND is_nullable='YES')))
    AND NOT EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='signup_reward_tickets' AND column_name='expires_at')
    AND EXISTS (SELECT 1 FROM tamaya.stores WHERE id='tamaya' AND firebase_project_id='tamayaapp'
      AND info->'signupReward'=${quote(JSON.stringify(snapshot.signupReward))}::jsonb
      AND info#>'{reward,operationsEnabled}'='true'::jsonb
      AND jsonb_typeof(info#>'{reward,combinationRule}')='string'
      AND length(btrim(info#>>'{reward,combinationRule}'))>0)) AS signup_rewards_ready;
`;
}

export async function prepareSignupRewardsMigration({ root = repositoryRoot, check = false } = {}) {
  const [sources, store] = await Promise.all([
    Promise.all(MIGRATIONS.map(async name => ({ name, sql: await readFile(join(root, 'server/supabase', name), 'utf8') }))),
    readFile(join(root, 'server/config/tamaya.json'), 'utf8'),
  ]);
  const sql = buildSignupRewardsMigration(sources, JSON.parse(store));
  const target = join(root, BUNDLE_PATH);
  if (check) {
    if (await readFile(target, 'utf8') !== sql) throw new Error('更新11のSQLが更新元・正式な店舗設定と一致しません。再生成してください。');
  } else await writeFile(target, sql, 'utf8');
  return { path: target, sql };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  Promise.resolve().then(() => {
    if (args.length > 1 || (args.length === 1 && args[0] !== '--check')) throw new Error('引数は --check のみ指定できます。');
    return prepareSignupRewardsMigration({ check: args[0] === '--check' });
  }).then(result => console.log('更新11のSQLの' + (args[0] === '--check' ? '一致を確認しました: ' : '準備ができました: ') + result.path))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
