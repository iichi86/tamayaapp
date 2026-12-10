-- Optional pickup reminders and 30-minute grace-period cancellation.
-- Existing reservations retain NULL policy and their previous behavior.
BEGIN;

ALTER TABLE tamaya.pickup_reservations
  ADD COLUMN IF NOT EXISTS pickup_policy_version text,
  ADD COLUMN IF NOT EXISTS auto_cancel_paused boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS auto_cancel_paused_at timestamptz,
  ADD COLUMN IF NOT EXISTS auto_cancelled_at timestamptz;

-- This ledger deduplicates lifecycle events across restarts and independent
-- workers. It contains no customer contact details or message content.
CREATE TABLE IF NOT EXISTS tamaya.pickup_lifecycle_events (
  store_id text NOT NULL,
  reservation_id uuid NOT NULL,
  event_key text NOT NULL CHECK (length(event_key) BETWEEN 1 AND 100),
  created_at timestamptz NOT NULL,
  PRIMARY KEY (store_id, reservation_id, event_key),
  FOREIGN KEY (store_id, reservation_id)
    REFERENCES tamaya.pickup_reservations(store_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS pickup_reservations_active_due
  ON tamaya.pickup_reservations(store_id, desired_pickup_at, id)
  WHERE status IN ('requested','approved');

ALTER TABLE tamaya.pickup_lifecycle_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE tamaya.pickup_lifecycle_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS server_access ON tamaya.pickup_lifecycle_events;
CREATE POLICY server_access ON tamaya.pickup_lifecycle_events
  TO tamaya_api USING (true) WITH CHECK (true);
REVOKE ALL ON tamaya.pickup_lifecycle_events FROM PUBLIC;
DO $$ DECLARE r text; BEGIN
  FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=r) THEN
      EXECUTE format('REVOKE ALL ON tamaya.pickup_lifecycle_events FROM %I', r);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON tamaya.pickup_lifecycle_events TO tamaya_api;

INSERT INTO tamaya.schema_migrations(version) VALUES(8) ON CONFLICT DO NOTHING;
COMMIT;
