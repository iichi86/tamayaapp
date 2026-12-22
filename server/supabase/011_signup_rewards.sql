-- One non-expiring registration discount per active member. Legacy finite coupons stay untouched.
BEGIN;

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
