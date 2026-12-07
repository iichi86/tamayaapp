-- Apply with the database owner. Adds physical pickup orders and notification
-- delivery only; existing members, stamps, coupons and QR signing are unchanged.
BEGIN;
CREATE TABLE IF NOT EXISTS tamaya.pickup_offers (
  id uuid PRIMARY KEY,
  store_id text NOT NULL REFERENCES tamaya.stores(id),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 1000),
  price_yen integer NOT NULL CHECK (price_yen BETWEEN 1 AND 100000000),
  published boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE(store_id,id)
);
CREATE TABLE IF NOT EXISTS tamaya.pickup_reservations (
  id uuid PRIMARY KEY,
  store_id text NOT NULL REFERENCES tamaya.stores(id),
  member_id uuid,
  offer_id uuid NOT NULL,
  product_name text NOT NULL CHECK (length(product_name) BETWEEN 1 AND 80),
  unit_price_yen integer NOT NULL CHECK (unit_price_yen BETWEEN 1 AND 100000000),
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 99),
  total_amount_yen integer NOT NULL CHECK (total_amount_yen BETWEEN 1 AND 100000000),
  desired_pickup_at timestamptz NOT NULL,
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  status text NOT NULL CHECK (status IN ('requested','awaiting_payment','paid','rejected','cancelled','expired','collected','refund_required','refunded')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  payment_expires_at timestamptz,
  paid_at timestamptz,
  collected_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CHECK (total_amount_yen::bigint = unit_price_yen::bigint * quantity),
  UNIQUE(store_id,id),
  FOREIGN KEY(store_id,member_id) REFERENCES tamaya.members(store_id,id) ON DELETE SET NULL (member_id),
  FOREIGN KEY(store_id,offer_id) REFERENCES tamaya.pickup_offers(store_id,id)
);
CREATE INDEX IF NOT EXISTS pickup_reservations_member ON tamaya.pickup_reservations(store_id,member_id,created_at DESC);
CREATE INDEX IF NOT EXISTS pickup_reservations_staff ON tamaya.pickup_reservations(store_id,status,created_at DESC);
CREATE TABLE IF NOT EXISTS tamaya.pickup_checkouts (
  id uuid PRIMARY KEY,
  store_id text NOT NULL,
  reservation_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{0,31}$'),
  method text NOT NULL CHECK (method IN ('card','paypay')),
  idempotency_key text NOT NULL UNIQUE,
  lease_id uuid NOT NULL,
  lease_until timestamptz NOT NULL,
  session_id text,
  session_url text,
  expires_at timestamptz NOT NULL,
  result_unknown boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE(store_id,reservation_id),
  UNIQUE(provider,session_id),
  FOREIGN KEY(store_id,reservation_id) REFERENCES tamaya.pickup_reservations(store_id,id)
);
ALTER TABLE tamaya.pickup_checkouts ADD COLUMN IF NOT EXISTS result_unknown boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS tamaya.pickup_payment_events (
  provider text NOT NULL,
  event_id text NOT NULL,
  store_id text NOT NULL,
  reservation_id uuid NOT NULL,
  session_id text NOT NULL,
  fingerprint text NOT NULL,
  status text NOT NULL CHECK (status IN ('paid','failed','expired','refunded')),
  amount_yen integer NOT NULL,
  occurred_at timestamptz NOT NULL,
  processed_at timestamptz NOT NULL,
  PRIMARY KEY(provider,event_id),
  FOREIGN KEY(store_id,reservation_id) REFERENCES tamaya.pickup_reservations(store_id,id)
);
CREATE TABLE IF NOT EXISTS tamaya.push_devices (
  id uuid PRIMARY KEY,
  store_id text NOT NULL REFERENCES tamaya.stores(id),
  installation_id uuid NOT NULL,
  uid text NOT NULL CHECK (length(uid) BETWEEN 1 AND 128),
  token text NOT NULL UNIQUE CHECK (length(token) BETWEEN 8 AND 300),
  platform text NOT NULL CHECK (platform IN ('ios','android')),
  booking_updates boolean NOT NULL DEFAULT false,
  marketing boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE(store_id,installation_id)
);
CREATE INDEX IF NOT EXISTS push_devices_recipient ON tamaya.push_devices(store_id,uid) WHERE active;
CREATE TABLE IF NOT EXISTS tamaya.push_deliveries (
  id uuid PRIMARY KEY,
  store_id text NOT NULL REFERENCES tamaya.stores(id),
  device_id uuid NOT NULL REFERENCES tamaya.push_devices(id) ON DELETE CASCADE,
  recipient_uid text NOT NULL,
  event_key text NOT NULL CHECK (length(event_key) <= 200),
  category text NOT NULL CHECK (category IN ('booking','marketing')),
  audience text NOT NULL CHECK (audience IN ('member','staff')),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 80),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 1000),
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','leased','accepted','delivered','failed')),
  attempts integer NOT NULL DEFAULT 0,
  lease_id uuid,
  lease_until timestamptz,
  ticket_id text,
  next_attempt_at timestamptz NOT NULL,
  error_code text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE(store_id,event_key,device_id)
);
CREATE INDEX IF NOT EXISTS push_deliveries_pending ON tamaya.push_deliveries(next_attempt_at) WHERE state IN ('pending','leased','accepted');

-- Erase free text and device bindings when the existing account-deletion
-- process removes a member. Non-identifying financial references remain.
CREATE OR REPLACE FUNCTION tamaya.anonymize_commerce_member() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, tamaya AS $$
BEGIN
  UPDATE tamaya.pickup_reservations SET note='' WHERE store_id=OLD.store_id AND member_id=OLD.id;
  DELETE FROM tamaya.push_devices WHERE store_id=OLD.store_id AND uid=OLD.uid;
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION tamaya.anonymize_commerce_member() FROM PUBLIC;
DROP TRIGGER IF EXISTS anonymize_commerce_member ON tamaya.members;
CREATE TRIGGER anonymize_commerce_member BEFORE DELETE ON tamaya.members
FOR EACH ROW EXECUTE FUNCTION tamaya.anonymize_commerce_member();

DO $$ DECLARE t text; r text; BEGIN
  FOREACH t IN ARRAY ARRAY['pickup_offers','pickup_reservations','pickup_checkouts','pickup_payment_events','push_devices','push_deliveries'] LOOP
    EXECUTE format('ALTER TABLE tamaya.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE tamaya.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('DROP POLICY IF EXISTS server_access ON tamaya.%I',t);
    EXECUTE format('CREATE POLICY server_access ON tamaya.%I TO tamaya_api USING (true) WITH CHECK (true)',t);
    EXECUTE format('REVOKE ALL ON tamaya.%I FROM PUBLIC',t);
    FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
      IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('REVOKE ALL ON tamaya.%I FROM %I',t,r); END IF;
    END LOOP;
    EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON tamaya.%I TO tamaya_api',t);
  END LOOP;
END $$;
INSERT INTO tamaya.schema_migrations(version) VALUES(4) ON CONFLICT DO NOTHING;
COMMIT;
