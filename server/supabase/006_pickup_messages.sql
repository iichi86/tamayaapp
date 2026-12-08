-- Reservation-scoped customer/staff chat. Existing pickup works before this migration.
BEGIN;
CREATE TABLE IF NOT EXISTS tamaya.pickup_messages (
  id uuid PRIMARY KEY,
  store_id text NOT NULL,
  reservation_id uuid NOT NULL,
  sequence integer NOT NULL CHECK (sequence>0),
  sender_role text NOT NULL CHECK (sender_role IN ('customer','staff')),
  sender_uid text NOT NULL CHECK (length(sender_uid) BETWEEN 1 AND 128),
  text text NOT NULL CHECK (length(btrim(text)) BETWEEN 1 AND 1000),
  created_at timestamptz NOT NULL,
  UNIQUE(store_id,reservation_id,sequence),
  FOREIGN KEY(store_id,reservation_id) REFERENCES tamaya.pickup_reservations(store_id,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS pickup_messages_sender_rate ON tamaya.pickup_messages(store_id,sender_uid,created_at DESC);
ALTER TABLE tamaya.pickup_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE tamaya.pickup_messages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS server_access ON tamaya.pickup_messages;
CREATE POLICY server_access ON tamaya.pickup_messages TO tamaya_api USING (true) WITH CHECK (true);
REVOKE ALL ON tamaya.pickup_messages FROM PUBLIC;
DO $$ DECLARE r text; BEGIN
  FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON tamaya.pickup_messages FROM %I',r); END IF;
  END LOOP;
END $$;
GRANT SELECT,INSERT,UPDATE,DELETE ON tamaya.pickup_messages TO tamaya_api;

CREATE OR REPLACE FUNCTION tamaya.anonymize_commerce_member() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, tamaya AS $$
BEGIN
  UPDATE tamaya.pickup_messages SET sender_uid='withdrawn:' || id::text
    WHERE store_id=OLD.store_id AND sender_uid=OLD.uid;
  -- New receipts keep only message IDs, but remove legacy DTO-shaped receipts too.
  DELETE FROM tamaya.idempotency i USING tamaya.pickup_reservations r
    WHERE r.store_id=OLD.store_id AND r.member_id=OLD.id
      AND i.store_id=r.store_id AND i.response->>'reservationId'=r.id::text;
  DELETE FROM tamaya.pickup_messages m USING tamaya.pickup_reservations r
    WHERE r.store_id=OLD.store_id AND r.member_id=OLD.id
      AND m.store_id=r.store_id AND m.reservation_id=r.id;
  UPDATE tamaya.idempotency i
    SET response=i.response || '{"customerName":"","customerPhone":"","note":"","customer":null}'::jsonb
    FROM tamaya.pickup_reservations r
    WHERE r.store_id=OLD.store_id AND r.member_id=OLD.id
      AND i.store_id=r.store_id AND i.response->>'id'=r.id::text;
  UPDATE tamaya.pickup_reservations SET customer_name='',customer_phone='',note=''
    WHERE store_id=OLD.store_id AND member_id=OLD.id;
  DELETE FROM tamaya.push_devices WHERE store_id=OLD.store_id AND uid=OLD.uid;
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION tamaya.anonymize_commerce_member() FROM PUBLIC;

-- Idempotent repair for an already withdrawn or expired reservation.
DELETE FROM tamaya.idempotency i USING tamaya.pickup_reservations r
  WHERE (r.member_id IS NULL OR r.desired_pickup_at<=clock_timestamp()-interval '90 days')
    AND i.store_id=r.store_id AND i.response->>'reservationId'=r.id::text;
DELETE FROM tamaya.pickup_messages m USING tamaya.pickup_reservations r
  WHERE (r.member_id IS NULL OR r.desired_pickup_at<=clock_timestamp()-interval '90 days')
    AND m.store_id=r.store_id AND m.reservation_id=r.id;
INSERT INTO tamaya.schema_migrations(version) VALUES(6) ON CONFLICT DO NOTHING;
COMMIT;
