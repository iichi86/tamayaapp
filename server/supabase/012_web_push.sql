-- Browser subscriptions extend the existing authorized delivery queue.
BEGIN;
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
