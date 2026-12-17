-- Store-controlled categories, offer order and one/two/three-column menu presentation.
-- Existing offers, prices, reservation snapshots and notification choices are untouched.
BEGIN;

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
COMMIT;
