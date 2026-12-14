-- Store announcements and informational calendar overrides.
-- Existing notification opt-ins and reservations keep their previous behavior.
BEGIN;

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
