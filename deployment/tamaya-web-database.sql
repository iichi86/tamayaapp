-- Tamaya Web app: apply missing update 10, then canonical 11 and 12 using the database owner.
-- Obtain and verify a fresh backup before execution. No public web deployment or delivery is performed here.
-- Generated from server/supabase updates 10, 11 and 12; do not edit this bundle.
-- 010_menu_layout.sql SHA256: 3f6c2f88f30b594067baaf369c694a2c06efeb753e75cdcf9931e23c1e2c6709
-- 011_signup_rewards.sql SHA256: 1a38b82f82681fda22949f01587a30d49e25cf8a0b91a0f7a17ee78663ecd4b1
-- 012_web_push.sql SHA256: 97a71f903cfcb0aa6d92f858bb628632e97884f43bf5562c9fc36a3b6ed3d4fc
-- Approved store/legal snapshot SHA256: 245064b2a7526b2ab7eb4e039f58c0c552421bbdae30bd572bbe563b0aa11987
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
        OR info->'signupReward'='{"enabled":true,"version":"signup-v1"}'::jsonb)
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

-- Activate only a never-applied approved signup program. Existing pauses are preserved.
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


-- Update the approved Web privacy notice once; do not reset later intentional legal changes.
UPDATE tamaya.stores SET info=jsonb_set(jsonb_set(info,
  '{legal,privacyVersion}',to_jsonb('2026-12-25-1'::text),true),
  '{legal,privacyText}',to_jsonb('むさしの玉屋 会員サービス プライバシーポリシー

1．運営者と利用目的

オンエイト（個人事業）は、本サービスで取り扱う情報を、会員の本人確認、会員証の表示、来店スタンプ・特典の管理、誕生日特典の発行・利用管理、取り置きの受付・受渡しと連絡、操作の重複や不正利用の防止、お問い合わせ対応のために利用します。

2．取り扱う情報

登録メールアドレス、ログイン用の識別子、パスワード等の認証情報は、GoogleのFirebase Authenticationで取り扱います。本サービス独自の会員データベースへ、メールアドレスやパスワードを保存する仕組みではありません。

会員データベースには、ログイン用の識別子、ニックネーム、会員番号、スタンプ残高、登録日時、スタンプの付与日時、特典の発行・使用履歴、同意した規約・方針の版と日時、スタッフ権限を保存します。1.0.2以降の金額入力のない付与画面では、お会計金額を入力・保存しません。旧版の金額入力を使用した付与記録と更新前の履歴は、従来の保存・削除方針に従って保管します。管理画面の操作履歴は、今回の更新以降新たに作成しません。

不正な大量アクセスを防ぐため、IPアドレス等の通信情報を処理します。Firebase Authenticationも、登録・認証時の安全性確保と不正利用の防止のため、IPアドレスとユーザーエージェント（端末・ソフトウェア等の情報）を処理します。

3．外部サービスと国外での取り扱い

認証にはGoogleのFirebase Authenticationを利用します。Googleの公式資料では、米国のデータセンターで稼働し、米国内で処理すると説明されています。

会員・スタッフ権限・スタンプ・特典等のデータの保管にはSupabase PostgreSQLを利用し、保存先は韓国・ソウルに設定しています。管理サーバーはRenderを利用し、稼働地域は米国・オハイオに設定しています。サービス提供に伴い、これらの国外のサービスで情報を取り扱います。

提供事業者のデータの取り扱いに関する資料：
Firebase：https://firebase.google.com/support/privacy
Supabase：https://supabase.com/privacy
Render：https://render.com/privacy

4．端末とカメラ

ログイン状態を維持する情報と、通信結果が不明な操作を重複させず再試行するための情報を、お使いの端末にも保存します。また、起動時の表示を早くするため、店舗情報や営業時間・利用条件などの公開情報を端末に一時保存します。端末の保存情報で会員の認証やスタンプ・特典の付与権限を判断しません。

カメラは、店舗スタッフが会員QRコードを読み取るために使用します。読み取ったQRの文字情報を管理サーバーへ送り、会員を確認します。写真・録画を保存したり、カメラの映像を送信したりする機能は設けていません。広告識別子による追跡や広告配信の機能も設けていません。

5．会員情報の保管と退会時の削除

会員情報は、退会するまで保管します。長期間の未利用を理由に、会員を自動削除する運用は行いません。

退会操作では本人確認後に会員機能を停止し、認証アカウントと会員情報の削除処理を進めます。外部サービスとの通信に失敗した場合は、サーバーの稼働中に再試行します。削除処理が完了していない場合は、処理中として案内します。

Googleの公式説明では、Firebase AuthenticationのIPログは数週間保存されます。その他の認証情報は、運営者によるFirebase上の対象ユーザーの削除開始まで保持され、その後180日以内に稼働中のシステムとバックアップから削除されます。この期間は、アプリでのアカウント利用停止や、次に説明する業務記録の90日削除とは別の、Firebase側のデータ削除に関するものです。

6．退会後に残る業務記録

会員情報の削除後も、会員情報への参照を外した利用・操作の記録が一時的に残ります。これには日時、会計金額、特典番号等が含まれます。

退会後に会員への参照がなくなったスタンプ・特典・退会した会員に関する操作記録は、記録の発生から90日経過後、サーバー稼働中の定期処理で順次削除します。退会処理の完了記録は、処理完了から90日経過後に削除対象とします。現在の会員に結び付く履歴と、未完了の退会処理は、この期限削除の対象にしません。

7．ログとバックアップ

提供事業者側のログやバックアップには、各社の保存・削除条件に従って情報が残る場合があります。上記のデータベース内の90日削除は、別に保管されるログやバックアップの全情報を同じ時点で消去することを意味しません。

障害復旧のために取得したバックアップから復元する際は、退会済みの会員情報や停止済みの権限が再び利用されないよう確認・処理してからサービスを再開します。

8．取り扱いに関する問い合わせ

情報の開示・訂正・削除や取り扱いに関するお問い合わせは、オンエイト（080-4909-7012）へご連絡ください。本人確認のうえ対応します。運営者の氏名・住所等の必要な事業者情報についても、ご本人のお問い合わせに応じて上記窓口から個別に案内します。

重要な取り扱いの変更はアプリ内で案内し、変更内容に応じて必要な確認を行います。

9．取り置きと通知の情報

取り置き機能を提供する場合、お名前、電話番号、商品、数量、税込金額、受取希望日時、備考、受付・受渡しの状況を、取り置きの受付、本人の予約確認、商品受渡しと必要な連絡のために利用します。お名前・電話番号は取り置きごとに入力する情報であり、会員のニックネームとは別に取り扱います。本人と権限のある店舗スタッフが確認でき、他の会員や公開の商品一覧には表示しません。

取り置きごとのチャットでは、メッセージ本文、送信者の区分・アカウント識別子、送信日時を、取り置きに関する連絡・お問い合わせ対応のために保存します。取り置きの本人と権限のある店舗スタッフだけが閲覧できます。メッセージは受取希望日時から90日経過後、サーバー稼働中の定期処理で順次削除します。取り置きを申し込んだ会員の削除時には、その取り置きのチャットを削除します。店舗スタッフのアカウントを削除した場合は、他の会員に属するチャットを残しつつ、削除されたスタッフのアカウント識別子を匿名化します。

取り置きのお名前・電話番号・備考は、会員削除時に消去します。会員が継続している場合も、受取希望日時から90日経過後、サーバー稼働中の定期処理で順次消去します。操作の重複防止用に保存された応答内の同じ情報も対象とします。別に保管されるバックアップ等の取り扱いは、7項をご確認ください。

通知を希望する場合、端末の通知トークン、端末登録用の識別子、通知の受信設定、配信確認に必要な情報を保存し、Expo Push Service、Appleの通知サービス、Googleの通知サービスを利用します。これらのサービスで国外処理される場合があります。取り置き通知の本文には、お客様の氏名、電話番号、備考、チャット本文を載せません。タイムセールの受信は取り置き通知と別に選択できます。

退会処理では通知の端末登録を解除し、会員削除時に予約の会員参照を切り離します。

10．誕生日特典の情報

誕生日特典の登録は任意です。登録時には誕生月（1〜12月）だけを受け取り、誕生年・日にちや生年月日全体は取得しません。登録しなくても、既存の会員機能をご利用いただけます。登録した誕生月を訂正したい場合は、店舗へご相談ください。

会員に結び付けた誕生月、登録日時、年ごとのクーポン発行情報・利用履歴を、誕生月の判定、年1枚・1回の発行・利用管理、有効期限の確認、重複処理・不正利用の防止、お問い合わせ対応のために、既存の会員データベースに保存します。登録時に確認した最新の利用規約・プライバシーポリシーの版と同意日時も記録します。新しい外部サービスは追加せず、3項のサービスで取り扱います。

会員情報を削除する際には、誕生月と会員に結び付いた年ごとの発行情報も削除します。会員への参照を外した特典・利用の業務記録は6項の90日間の削除方針に従います。別に保管されるログ・バックアップの取り扱いと復元時の確認は7項のとおりです。

11．取り置きの再通知・自動キャンセルに必要な情報

取り置きの申込時に確認した自動キャンセルのルールの版、自動キャンセルの期限、停止・自動キャンセルの状態や日時などを、取り置きの管理、対応漏れの防止とお問い合わせ対応のために保存します。また、同じ取り置きの同じ段階の通知を重複させないため、取り置きと通知段階を識別する処理用の記録を保存します。これらは取り置きの状態と通知処理に必要な情報であり、管理画面の一般的な操作履歴を新たに収集するものではありません。

通知の配信事業者による受付・到達確認は、店舗やお客様が通知を読んだことの確認ではありません。タイムセールの受信設定とは別に、取り置き通知の受信設定を利用します。通知本文にお名前・電話番号・備考・チャット本文を載せない取り扱いは継続します。

自動キャンセルによって、取り置きの履歴やチャットをその場で削除することはありません。お名前・電話番号・備考、チャット、退会時の消去、会員への参照を外した業務記録、ログ・バックアップには、それぞれ本方針の既存の保存・削除条件を適用します。新しい外部サービスや広告目的の利用は追加しません。

12．Web版とブラウザ通知

Web版でも、アプリ版と同じ会員情報、スタンプ、特典、取り置きとチャットを利用します。ログイン状態等は、お使いのブラウザにも保存します。共有端末では、ご利用後にログアウトしてください。

ブラウザの通知を希望して許可した場合は、通知の購読先URL、配信に必要な公開鍵等の購読情報、端末登録用の識別子、受信設定を保存します。ブラウザに応じてGoogle、Apple、Mozilla、Microsoft等の通知配信サービスを経由し、国外で処理される場合があります。通知本文にお名前、電話番号、備考、チャット本文を載せない取り扱いは継続します。通知の停止、ログアウト、退会時には、その端末と会員の通知登録を解除します。

ブラウザ内には、ログイン中の通知登録を区別する識別子と受信設定も保存します。別の会員でログインした際に、以前の会員宛ての通知を表示しないために利用します。Web版のオフライン表示のために会員QR、特典、予約、チャットや認証APIの応答をキャッシュする機能は設けません。通信できないときは通信が必要である旨を案内します。

ブラウザでのカメラ読み取りも、端末内で会員QRを読み取るためだけに使用します。映像、写真、音声を保存したり、サーバーへ送信したりしません。

適用日：2026年12月25日'::text),true)
WHERE id='tamaya' AND firebase_project_id='tamayaapp'
  AND NOT EXISTS (SELECT 1 FROM tamaya.schema_migrations WHERE version=12);

-- Browser subscriptions extend the existing authorized delivery queue.
DO $$ DECLARE target regclass := 'tamaya.push_devices'::regclass; platform_att smallint; item record; BEGIN
  SELECT attnum INTO platform_att FROM pg_attribute WHERE attrelid=target AND attname='platform' AND NOT attisdropped;
  IF platform_att IS NULL THEN RAISE EXCEPTION 'Existing push device platform is missing'; END IF;
  FOR item IN SELECT conname,pg_get_expr(conbin,conrelid) AS expression FROM pg_constraint
    WHERE conrelid=target AND contype='c' AND conkey=ARRAY[platform_att]::smallint[] LOOP
    IF item.expression NOT IN (
      '(platform = ANY (ARRAY[''ios''::text, ''android''::text]))',
      '(platform = ANY (ARRAY[''ios''::text, ''android''::text, ''web''::text]))'
    ) THEN RAISE EXCEPTION 'Unexpected existing platform constraint'; END IF;
    EXECUTE format('ALTER TABLE tamaya.push_devices DROP CONSTRAINT %I', item.conname);
  END LOOP;
END $$;
ALTER TABLE tamaya.push_devices ADD CONSTRAINT push_devices_platform_check CHECK (platform IN ('ios','android','web'));

CREATE TABLE IF NOT EXISTS tamaya.web_push_subscriptions (
  device_id uuid PRIMARY KEY REFERENCES tamaya.push_devices(id) ON DELETE CASCADE,
  subscription jsonb NOT NULL CHECK (jsonb_typeof(subscription)='object'
    AND octet_length(subscription::text)<=8192 AND subscription ?& ARRAY['endpoint','keys']
    AND jsonb_typeof(subscription->'endpoint')='string' AND length(subscription->>'endpoint') BETWEEN 20 AND 4096
    AND jsonb_typeof(subscription->'keys')='object' AND subscription->'keys' ?& ARRAY['p256dh','auth']
    AND jsonb_typeof(subscription#>'{keys,p256dh}')='string' AND length(subscription#>>'{keys,p256dh}')=87
    AND jsonb_typeof(subscription#>'{keys,auth}')='string' AND length(subscription#>>'{keys,auth}')=22),
  binding_id uuid NOT NULL,
  created_at timestamptz NOT NULL
);
DO $$ DECLARE
  target regclass := 'tamaya.web_push_subscriptions'::regclass;
  device_att smallint; parent_att smallint;
BEGIN
  SELECT attnum INTO device_att FROM pg_attribute WHERE attrelid=target AND attname='device_id' AND NOT attisdropped;
  SELECT attnum INTO parent_att FROM pg_attribute WHERE attrelid='tamaya.push_devices'::regclass AND attname='id' AND NOT attisdropped;
  IF (SELECT count(*) FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='web_push_subscriptions')<>4
    OR (SELECT count(*) FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='web_push_subscriptions' AND is_nullable='NO'
      AND ((column_name IN ('device_id','binding_id') AND data_type='uuid') OR (column_name='subscription' AND data_type='jsonb')
        OR (column_name='created_at' AND data_type='timestamp with time zone')))<>4
    OR NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid=target AND contype='p' AND conkey=ARRAY[device_att]::smallint[])
    OR NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='tamaya.web_push_subscriptions'::regclass AND contype='f'
      AND conkey=ARRAY[device_att]::smallint[] AND confkey=ARRAY[parent_att]::smallint[]
      AND confrelid='tamaya.push_devices'::regclass AND confdeltype='c' AND convalidated)
    OR (SELECT count(*) FROM pg_constraint WHERE conrelid=target AND contype='c' AND convalidated)<>1
    OR NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid=target AND contype='c' AND convalidated
      AND pg_get_expr(conbin,conrelid)=$web_push_check$((jsonb_typeof(subscription) = 'object'::text) AND (octet_length((subscription)::text) <= 8192) AND (subscription ?& ARRAY['endpoint'::text, 'keys'::text]) AND (jsonb_typeof((subscription -> 'endpoint'::text)) = 'string'::text) AND ((length((subscription ->> 'endpoint'::text)) >= 20) AND (length((subscription ->> 'endpoint'::text)) <= 4096)) AND (jsonb_typeof((subscription -> 'keys'::text)) = 'object'::text) AND ((subscription -> 'keys'::text) ?& ARRAY['p256dh'::text, 'auth'::text]) AND (jsonb_typeof((subscription #> '{keys,p256dh}'::text[])) = 'string'::text) AND (length((subscription #>> '{keys,p256dh}'::text[])) = 87) AND (jsonb_typeof((subscription #> '{keys,auth}'::text[])) = 'string'::text) AND (length((subscription #>> '{keys,auth}'::text[])) = 22))$web_push_check$) THEN
    RAISE EXCEPTION 'Unexpected browser subscription schema; update 12 was not applied';
  END IF;
END $$;
ALTER TABLE tamaya.web_push_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE tamaya.web_push_subscriptions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS server_access ON tamaya.web_push_subscriptions;
CREATE POLICY server_access ON tamaya.web_push_subscriptions TO tamaya_api USING (true) WITH CHECK (true);
REVOKE ALL ON tamaya.web_push_subscriptions FROM PUBLIC;
DO $$ DECLARE role_name text; BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN EXECUTE format('REVOKE ALL ON tamaya.web_push_subscriptions FROM %I',role_name); END IF;
  END LOOP;
END $$;
GRANT SELECT,INSERT,UPDATE,DELETE ON tamaya.web_push_subscriptions TO tamaya_api;
INSERT INTO tamaya.schema_migrations(version) VALUES(12) ON CONFLICT DO NOTHING;

COMMIT;

-- These are database-preparation flags, not proof of browser installation, VAPID setup or notification delivery.
SELECT
  (SELECT string_agg(version::text, ', ' ORDER BY version) FROM tamaya.schema_migrations) AS applied_updates,
  (EXISTS(SELECT 1 FROM tamaya.schema_migrations WHERE version=11)
    AND to_regclass('tamaya.signup_reward_tickets') IS NOT NULL
    AND EXISTS(SELECT 1 FROM tamaya.stores WHERE id='tamaya' AND firebase_project_id='tamayaapp'
      AND info->'signupReward'='{"enabled":true,"version":"signup-v1"}'::jsonb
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
