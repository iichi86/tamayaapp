-- Tamaya 1.8.0: apply missing update 10, then update 11 using the database owner.
-- Obtain and verify a current backup before execution.
-- Generated from server/supabase updates 10 and 11; do not edit this bundle.
-- 010_menu_layout.sql SHA256: 3f6c2f88f30b594067baaf369c694a2c06efeb753e75cdcf9931e23c1e2c6709
-- 011_signup_rewards.sql SHA256: 1a38b82f82681fda22949f01587a30d49e25cf8a0b91a0f7a17ee78663ecd4b1
-- Approved store snapshot SHA256: 41f7835b751ae0809dea1b27f9c192853f425c1c457270ec52c012c51ddbed21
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
        OR info->'signupReward'='{"enabled":true,"version":"signup-v1"}'::jsonb)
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
-- Store-controlled categories, offer order and one/two/three-column menu presentation.
-- Existing offers, prices, reservation snapshots and notification choices are untouched.

CREATE TABLE IF NOT EXISTS tamaya.menu_layouts (
  store_id text PRIMARY KEY REFERENCES tamaya.stores(id) ON DELETE CASCADE,
  layout jsonb NOT NULL CHECK (jsonb_typeof(layout)='object'
    AND layout ? 'unassignedColumns' AND layout ? 'sections'
    AND layout->'unassignedColumns' IN ('1'::jsonb,'2'::jsonb,'3'::jsonb)
    AND jsonb_typeof(layout->'sections')='array'
    AND jsonb_array_length(layout->'sections') <= 100),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at timestamptz NOT NULL
);
-- A previous partial/manual table must not be advertised as migration 10.
DO $$ BEGIN
  IF (SELECT count(*) FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='menu_layouts' AND is_nullable='NO'
    AND ((column_name='store_id' AND data_type='text') OR (column_name='layout' AND data_type='jsonb')
      OR (column_name='version' AND data_type='integer') OR (column_name='updated_at' AND data_type='timestamp with time zone'))) <> 4
    OR NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='tamaya.menu_layouts'::regclass AND contype='p'
      AND conkey=ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid='tamaya.menu_layouts'::regclass AND attname='store_id')]::smallint[])
    OR NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='tamaya.menu_layouts'::regclass AND contype='f' AND confrelid='tamaya.stores'::regclass
      AND confdeltype='c'
      AND conkey=ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid='tamaya.menu_layouts'::regclass AND attname='store_id')]::smallint[]
      AND confkey=ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid='tamaya.stores'::regclass AND attname='id')]::smallint[])
    OR (SELECT count(*) FROM pg_constraint WHERE conrelid='tamaya.menu_layouts'::regclass AND contype='c') < 2 THEN
    RAISE EXCEPTION 'menu_layouts has an unexpected schema; migration 10 was not applied';
  END IF;
END $$;
ALTER TABLE tamaya.menu_layouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE tamaya.menu_layouts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS server_access ON tamaya.menu_layouts;
CREATE POLICY server_access ON tamaya.menu_layouts TO tamaya_api USING (true) WITH CHECK (true);
REVOKE ALL ON tamaya.menu_layouts FROM PUBLIC;
DO $$ DECLARE r text; BEGIN
  FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=r) THEN
      EXECUTE format('REVOKE ALL ON tamaya.menu_layouts FROM %I',r);
    END IF;
  END LOOP;
END $$;
GRANT SELECT,INSERT,UPDATE,DELETE ON tamaya.menu_layouts TO tamaya_api;

INSERT INTO tamaya.schema_migrations(version) VALUES(10) ON CONFLICT DO NOTHING;

$tamaya_source_10$;
  END IF;
END
$tamaya_apply_10$;

-- Activate the approved program before the canonical one-time backfill.
-- On reruns, preserve later intentional program/terms changes.
UPDATE tamaya.stores SET info=jsonb_set(jsonb_set(jsonb_set(info,
  '{signupReward}','{"enabled":true,"version":"signup-v1"}'::jsonb,true),
  '{legal,termsVersion}',to_jsonb('2026-12-22-1'::text),true),
  '{legal,termsText}',to_jsonb('むさしの玉屋 会員サービス利用規約

1．サービスと利用料

本サービスは、オンエイトが運営する「むさしの玉屋」の会員サービスです。会員登録、会員証、スタンプ・特典機能の利用料は無料です。通信に必要な費用はお客様の負担となります。

2．会員登録とログイン

ご本人が管理するメールアドレスで登録し、確認メールの手続きを行ってください。メールアドレスとパスワードはご本人が管理してください。機種変更後も同じメールアドレスでログインすれば、会員情報を利用できます。パスワードを忘れた場合は、登録メールアドレスで再設定できます。会員番号やニックネームだけを根拠とした、別アカウントへの情報移行は行いません。

3．来店スタンプ

生菓子・ギフト商品がスタンプの対象です。500円以上のお会計のある来店について、店舗スタッフが確認して1スタンプを付与します。同じ会員への付与は、日本時間で1日1回までです。店舗スタッフが対象のお会計を確認した上で会員QRコードを読み取ると、1スタンプを付与します。お会計金額のアプリへの入力は不要です。

4．特典

5スタンプに達すると5個を消費し、生菓子1つと交換できる特典を1枚発行します。当日の対象となる生菓子から、スタッフが1つ選んでお渡しします。

特典の有効期間は発行から90日間です。交換時に追加購入は必要なく、他の割引・クーポンと併用できます。使用済み・期限切れの特典は使えません。発行済みの特典は、発行時の条件で取り扱います。

5．店頭での確認

スタンプ付与と特典の使用は、店舗スタッフが来店・会計・会員情報を確認して行います。スタンプ・特典の換金、他の会員への譲渡、不正利用はできません。通信障害等で処理を確認できない場合は、店舗スタッフまたは問い合わせ窓口へご連絡ください。

6．退会

アプリの「設定」から「退会・アカウント削除」を申請できます。本人確認のため、現在のパスワードを入力します。退会によりスタンプと未使用の特典は失効し、元に戻せません。スタッフ権限がある方は、先にオーナーが権限を停止します。登録メールを利用できない場合等は、問い合わせ窓口へご相談ください。

7．お知らせと問い合わせ

重要なお知らせや利用条件の変更は、アプリ内で案内します。会員サービスへのお問い合わせは、オンエイト（080-4909-7012）で受け付けます。店舗の商品・営業時間等のお問い合わせ先は、むさしの玉屋（03-3381-7012）です。

8．お取り置き

取り置き受付を提供する場合、お店が掲載した商品・税込価格・受付状況を確認して、数量、受取希望日時、お名前、電話番号等を入力してお申し込みいただけます。お申し込みだけでは確定せず、店舗が承認した時点で取り置きが確定します。受付できない場合は店舗がその旨を回答します。

お支払いは商品を受け取る際に店頭でお願いします。アプリ内での決済やオンライン先払いは行いません。変更・キャンセル・受取のご相談は、店舗へご連絡ください。取り置きごとのチャットで店舗と文章をやり取りできます。メッセージを送っただけで、数量・受取希望日時・予約の承認状況が自動で変更されるものではありません。お店からの返答をご確認ください。返信に時間がかかる場合もあるため、お急ぎの場合は店舗へお電話ください。

取り置き商品のスタンプは、受取時に店舗スタッフが従来の条件で確認・付与します。取り置きの申込・承認・受渡し操作だけで自動付与するものではありません。

9．プッシュ通知

端末で通知を許可し、アプリの設定で受信を選択した場合に、取り置きの返答等を通知します。タイムセール等のお知らせは別に受信を選べます。端末設定・通信状態によって通知が届かない場合もあるため、取り置きの最新状況はアプリ内でご確認ください。

10．誕生日特典

誕生日特典をご希望の方は、最新の利用規約・プライバシーポリシーを確認して、誕生月（1〜12月）を任意で登録できます。誕生年・日にちの入力は不要です。登録しなくても、会員証や来店スタンプなどの既存の会員機能をご利用いただけます。一度登録した誕生月はアプリから変更できません。訂正が必要な場合は、店舗へご相談ください。

登録した誕生月に、会員1人につき1年に1枚、1回限り使える300円引きクーポンを発行します。発行・利用の対象は日本時間の誕生月のみで、有効期限はその月末までです。割引前の税込お会計が500円以上の場合に利用でき、店舗スタッフが条件を確認して使用処理を行います。お会計金額のアプリへの入力は不要です。他の割引・クーポンと併用できます。

誕生日特典は、4項のスタンプ特典とは別の特典であり、発行にスタンプを消費しません。スタンプ特典の90日間の有効期間は、誕生日特典には適用しません。使用済み・期限切れのクーポンは利用できません。

11．取り置きの確認・再通知と自動キャンセル

申込画面で「受取希望時刻から30分経過後の自動キャンセル」のルールを確認し、同意して作成した新しい取り置きに、この項の条件を適用します。同意していない従来の取り置きには、申込時の条件を適用し、新しい自動キャンセルの条件をさかのぼって適用しません。

新しい条件の取り置きでは、受取希望時刻の30分前を目安にご案内し、受取希望時刻を過ぎた場合にも状況を通知します。お客様への受取前のご案内は、店舗が承認した取り置きが対象です。店舗には、未承認の依頼の確認を促す再通知も行います。未承認の依頼は、通知が届いても取り置きが確定した意味ではありません。

未承認の依頼または承認済みの取り置きで、商品のお渡しが完了せずに受取希望時刻から30分を経過した場合、店舗が期限前に自動キャンセルを停止している場合を除き、自動でキャンセル処理を行います。キャンセル後は、その取り置きを継続している状態には戻りません。お急ぎの場合は店舗へお電話ください。

遅れる場合などは、期限前に店舗へご連絡ください。店舗スタッフがアプリの「自動キャンセルを停止」で処理した場合は、自動キャンセルを停止した状態で取り置きを継続します。チャットの送信だけでは、自動キャンセルは止まりません。店舗からの返答と、アプリの停止状態をご確認ください。店舗が停止中の自動キャンセルを再開する場合、すでに30分の期限を過ぎていれば、その時点で自動キャンセルとなります。

自動キャンセルは取り置きの受付・保管状態を終了する処理です。問い合わせに対応するため、取り置きの履歴やチャットをその場で消去する処理ではありません。個人情報やチャットの保管・削除には、プライバシーポリシーの条件を適用します。

通知には端末での許可とアプリの取り置き通知の受信設定が必要です。通信障害や端末・サーバーの状態によって通知や自動処理が遅れる場合があります。通知の送信だけで店舗やお客様が内容を確認したことにはなりません。最新の受付・停止・キャンセル状況はアプリ内でご確認ください。

12．会員登録特典

会員登録が完了した方に、1会員につき1枚の「会員登録100円引きチケット」を発行します。本特典の提供開始前から登録されている会員にも1枚を配布します。ログインのし直し、アプリの再インストール、チケットの使用等によって同じ会員へ再配布するものではありません。

割引前の税込500円以上のお買い上げ時に、店頭で1回限り、100円引きとして利用できます。有効期限はありません。他の割引・クーポンとの併用条件は、チケットに表示する条件をご確認ください。利用は店舗スタッフが確認して使用済みにします。

チケットの換金・譲渡はできません。退会により未使用のチケットは失効し、元に戻せません。

適用日：2026年12月22日'::text),true)
WHERE id='tamaya' AND firebase_project_id='tamayaapp'
  AND NOT EXISTS (SELECT 1 FROM tamaya.schema_migrations WHERE version=11);

-- One non-expiring registration discount per active member. Legacy finite coupons stay untouched.

CREATE TABLE IF NOT EXISTS tamaya.signup_reward_tickets (
  id text PRIMARY KEY CHECK (id ~ '^signup-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  store_id text NOT NULL REFERENCES tamaya.stores(id) ON DELETE CASCADE,
  member_id uuid,
  issued_at timestamptz NOT NULL,
  used_at timestamptz CHECK (used_at IS NULL OR used_at >= issued_at),
  benefit jsonb NOT NULL CHECK (jsonb_typeof(benefit)='object' AND benefit ?& ARRAY['kind','value','label']
    AND benefit->>'kind'='yen' AND benefit->'value'='100'::jsonb AND jsonb_typeof(benefit->'label')='string'
    AND char_length(benefit->>'label') BETWEEN 1 AND 80),
  eligible_products jsonb NOT NULL CHECK (jsonb_typeof(eligible_products)='array' AND jsonb_array_length(eligible_products)>0),
  combination_rule text NOT NULL CHECK (char_length(btrim(combination_rule)) BETWEEN 1 AND 1000),
  policy_version text NOT NULL CHECK (policy_version='signup-v1'),
  redemption_minimum_purchase_yen integer NOT NULL CHECK (redemption_minimum_purchase_yen=500),
  used_purchase_amount_yen integer CHECK (used_purchase_amount_yen IS NULL),
  UNIQUE(store_id,member_id),
  FOREIGN KEY(store_id,member_id) REFERENCES tamaya.members(store_id,id) ON DELETE SET NULL (member_id)
);

-- Do not mark an incompatible partial/manual table as prepared.
DO $$
DECLARE
  target regclass := 'tamaya.signup_reward_tickets'::regclass;
  id_att smallint; store_att smallint; member_att smallint;
  member_store_att smallint; member_id_att smallint; parent_store_att smallint;
BEGIN
  SELECT attnum INTO id_att FROM pg_attribute WHERE attrelid=target AND attname='id' AND NOT attisdropped;
  SELECT attnum INTO store_att FROM pg_attribute WHERE attrelid=target AND attname='store_id' AND NOT attisdropped;
  SELECT attnum INTO member_att FROM pg_attribute WHERE attrelid=target AND attname='member_id' AND NOT attisdropped;
  SELECT attnum INTO member_store_att FROM pg_attribute WHERE attrelid='tamaya.members'::regclass AND attname='store_id' AND NOT attisdropped;
  SELECT attnum INTO member_id_att FROM pg_attribute WHERE attrelid='tamaya.members'::regclass AND attname='id' AND NOT attisdropped;
  SELECT attnum INTO parent_store_att FROM pg_attribute WHERE attrelid='tamaya.stores'::regclass AND attname='id' AND NOT attisdropped;
  IF (SELECT count(*) FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='signup_reward_tickets') <> 11
    OR (SELECT count(*) FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='signup_reward_tickets'
      AND ((column_name IN ('id','store_id','combination_rule','policy_version') AND data_type='text' AND is_nullable='NO')
        OR (column_name='member_id' AND data_type='uuid' AND is_nullable='YES')
        OR (column_name='issued_at' AND data_type='timestamp with time zone' AND is_nullable='NO')
        OR (column_name='used_at' AND data_type='timestamp with time zone' AND is_nullable='YES')
        OR (column_name IN ('benefit','eligible_products') AND data_type='jsonb' AND is_nullable='NO')
        OR (column_name='redemption_minimum_purchase_yen' AND data_type='integer' AND is_nullable='NO')
        OR (column_name='used_purchase_amount_yen' AND data_type='integer' AND is_nullable='YES'))) <> 11
    OR EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='signup_reward_tickets' AND column_name='expires_at')
    OR NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid=target AND contype='p' AND conkey=ARRAY[id_att]::smallint[])
    OR NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid=target AND contype='u' AND conkey=ARRAY[store_att,member_att]::smallint[])
    OR NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid=target AND contype='f' AND confrelid='tamaya.stores'::regclass
      AND conkey=ARRAY[store_att]::smallint[] AND confkey=ARRAY[parent_store_att]::smallint[] AND confdeltype='c' AND convalidated)
    OR NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid=target AND contype='f' AND confrelid='tamaya.members'::regclass
      AND conkey=ARRAY[store_att,member_att]::smallint[] AND confkey=ARRAY[member_store_att,member_id_att]::smallint[]
      AND confdeltype='n' AND confdelsetcols=ARRAY[member_att]::smallint[] AND convalidated)
    OR ARRAY(SELECT pg_get_expr(conbin,conrelid) FROM pg_constraint WHERE conrelid=target AND contype='c' AND convalidated ORDER BY 1)
      IS DISTINCT FROM ARRAY(SELECT value FROM (VALUES
        ($signup_check$((char_length(btrim(combination_rule)) >= 1) AND (char_length(btrim(combination_rule)) <= 1000))$signup_check$),
        ($signup_check$((jsonb_typeof(benefit) = 'object'::text) AND (benefit ?& ARRAY['kind'::text, 'value'::text, 'label'::text]) AND ((benefit ->> 'kind'::text) = 'yen'::text) AND ((benefit -> 'value'::text) = '100'::jsonb) AND (jsonb_typeof((benefit -> 'label'::text)) = 'string'::text) AND ((char_length((benefit ->> 'label'::text)) >= 1) AND (char_length((benefit ->> 'label'::text)) <= 80)))$signup_check$),
        ($signup_check$((jsonb_typeof(eligible_products) = 'array'::text) AND (jsonb_array_length(eligible_products) > 0))$signup_check$),
        ($signup_check$((used_at IS NULL) OR (used_at >= issued_at))$signup_check$),
        ($signup_check$(id ~ '^signup-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text)$signup_check$),
        ($signup_check$(policy_version = 'signup-v1'::text)$signup_check$),
        ($signup_check$(redemption_minimum_purchase_yen = 500)$signup_check$),
        ($signup_check$(used_purchase_amount_yen IS NULL)$signup_check$)
      ) expected(value) ORDER BY value) THEN
    RAISE EXCEPTION 'signup_reward_tickets has an unexpected schema; update 11 was not applied';
  END IF;
END $$;
ALTER TABLE tamaya.signup_reward_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE tamaya.signup_reward_tickets FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS server_access ON tamaya.signup_reward_tickets;
CREATE POLICY server_access ON tamaya.signup_reward_tickets TO tamaya_api USING (true) WITH CHECK (true);
REVOKE ALL ON tamaya.signup_reward_tickets FROM PUBLIC;
DO $$ DECLARE role_name text; BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN
      EXECUTE format('REVOKE ALL ON tamaya.signup_reward_tickets FROM %I',role_name);
    END IF;
  END LOOP;
END $$;
GRANT SELECT,INSERT,UPDATE,DELETE ON tamaya.signup_reward_tickets TO tamaya_api;

-- All members in the initial eligible cohort receive the same distribution time.
-- A rerun preserves original ticket IDs, snapshots and used states.
INSERT INTO tamaya.signup_reward_tickets
  (id,store_id,member_id,issued_at,benefit,eligible_products,combination_rule,policy_version,redemption_minimum_purchase_yen)
SELECT 'signup-' || gen_random_uuid()::text,m.store_id,m.id,statement_timestamp(),
  '{"kind":"yen","value":100,"label":"会員登録100円引きチケット"}'::jsonb,
  '["店頭の商品"]'::jsonb,s.info#>>'{reward,combinationRule}','signup-v1',500
FROM tamaya.members m JOIN tamaya.stores s ON s.id=m.store_id
WHERE m.state='active' AND s.info#>'{signupReward,enabled}'='true'::jsonb
  AND s.info#>>'{signupReward,version}'='signup-v1' AND s.info#>'{reward,operationsEnabled}'='true'::jsonb
  AND jsonb_typeof(s.info#>'{reward,combinationRule}')='string' AND length(btrim(s.info#>>'{reward,combinationRule}'))>0
  AND NOT EXISTS(SELECT 1 FROM tamaya.deletion_jobs d WHERE d.firebase_project_id=s.firebase_project_id AND d.uid=m.uid AND d.state='pending')
ON CONFLICT(store_id,member_id) DO NOTHING;

INSERT INTO tamaya.schema_migrations(version) VALUES(11) ON CONFLICT DO NOTHING;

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
      AND info->'signupReward'='{"enabled":true,"version":"signup-v1"}'::jsonb
      AND info#>'{reward,operationsEnabled}'='true'::jsonb
      AND jsonb_typeof(info#>'{reward,combinationRule}')='string'
      AND length(btrim(info#>>'{reward,combinationRule}'))>0)) AS signup_rewards_ready;
