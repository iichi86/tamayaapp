-- Tamaya 1.6.0: apply update 9 using the database owner.
-- Obtain and verify a current backup before execution.
-- Generated from server/supabase/009_store_updates.sql; do not edit this bundle.
-- SHA256: 638fbfd87ee07b8b559e32c976879d14d9bf7b19e3593eb7a2f4a1192e686781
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
  IF EXISTS (SELECT 1 FROM generate_series(1,8) AS required(version)
    WHERE NOT EXISTS (SELECT 1 FROM tamaya.schema_migrations m WHERE m.version=required.version))
    OR EXISTS (SELECT 1 FROM tamaya.schema_migrations WHERE version NOT BETWEEN 1 AND 9) THEN
    RAISE EXCEPTION '既存の更新1〜8、または未知の更新番号を確認してください。更新は適用していません。';
  END IF;
END
$tamaya_preflight$;

-- Store announcements and informational calendar overrides.
-- Existing notification opt-ins and reservations keep their previous behavior.

ALTER TABLE tamaya.notices
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS last_notified_version integer NOT NULL DEFAULT 0;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='tamaya.notices'::regclass AND conname='notices_revision_check') THEN
    ALTER TABLE tamaya.notices ADD CONSTRAINT notices_revision_check
      CHECK (version >= 1 AND last_notified_version >= 0 AND last_notified_version <= version);
  END IF;
END $$;

ALTER TABLE tamaya.push_devices ADD COLUMN IF NOT EXISTS notices boolean NOT NULL DEFAULT false;
ALTER TABLE tamaya.push_deliveries DROP CONSTRAINT IF EXISTS push_deliveries_category_check;
ALTER TABLE tamaya.push_deliveries ADD CONSTRAINT push_deliveries_category_check
  CHECK (category IN ('booking','marketing','notices'));

CREATE TABLE IF NOT EXISTS tamaya.calendar_day_overrides (
  store_id text NOT NULL REFERENCES tamaya.stores(id) ON DELETE CASCADE,
  date date NOT NULL CHECK (date BETWEEN DATE '1900-01-01' AND DATE '9999-12-31'),
  status text NOT NULL CHECK (status IN ('default','open','closed')),
  opens_at text,
  closes_at text,
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 200 AND note !~ '[[:cntrl:]]'),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (store_id,date),
  CHECK ((status='open' AND opens_at IS NOT NULL AND closes_at IS NOT NULL
    AND opens_at ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
    AND closes_at ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND opens_at < closes_at)
    OR (status IN ('default','closed') AND opens_at IS NULL AND closes_at IS NULL)),
  CHECK (status <> 'default' OR note='')
);
ALTER TABLE tamaya.calendar_day_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE tamaya.calendar_day_overrides FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS server_access ON tamaya.calendar_day_overrides;
CREATE POLICY server_access ON tamaya.calendar_day_overrides TO tamaya_api USING (true) WITH CHECK (true);
REVOKE ALL ON tamaya.calendar_day_overrides FROM PUBLIC;
DO $$ DECLARE r text; BEGIN
  FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=r) THEN
      EXECUTE format('REVOKE ALL ON tamaya.calendar_day_overrides FROM %I',r);
    END IF;
  END LOOP;
END $$;
GRANT SELECT,INSERT,UPDATE,DELETE ON tamaya.calendar_day_overrides TO tamaya_api;

INSERT INTO tamaya.schema_migrations(version) VALUES(9) ON CONFLICT DO NOTHING;

COMMIT;

-- These flags describe DB preparation, not deployed code or device delivery.
SELECT
  (SELECT string_agg(version::text, ', ' ORDER BY version) FROM tamaya.schema_migrations) AS applied_updates,
  (EXISTS (SELECT 1 FROM tamaya.schema_migrations WHERE version=9)
    AND EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='tamaya' AND c.relname='calendar_day_overrides' AND c.relrowsecurity AND c.relforcerowsecurity)) AS calendar_ready,
  (EXISTS (SELECT 1 FROM tamaya.schema_migrations WHERE version=9)
    AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='push_devices' AND column_name='notices')
    AND (SELECT count(*)=2 FROM information_schema.columns WHERE table_schema='tamaya' AND table_name='notices'
      AND column_name IN ('version','last_notified_version'))) AS notice_push_tables_ready;
