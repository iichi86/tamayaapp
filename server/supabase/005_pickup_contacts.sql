-- Add store-payment pickup contacts without deleting historical orders or payments.
BEGIN;
ALTER TABLE tamaya.pickup_reservations
  ADD COLUMN IF NOT EXISTS customer_name text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS customer_phone text NOT NULL DEFAULT '';
ALTER TABLE tamaya.pickup_reservations DROP CONSTRAINT IF EXISTS pickup_reservations_status_check;
ALTER TABLE tamaya.pickup_reservations ADD CONSTRAINT pickup_reservations_status_check
  CHECK (status IN ('requested','approved','awaiting_payment','paid','rejected','cancelled','expired','collected','refund_required','refunded'));
ALTER TABLE tamaya.pickup_reservations DROP CONSTRAINT IF EXISTS pickup_contact_name_length;
ALTER TABLE tamaya.pickup_reservations ADD CONSTRAINT pickup_contact_name_length CHECK (length(customer_name)<=80);
ALTER TABLE tamaya.pickup_reservations DROP CONSTRAINT IF EXISTS pickup_contact_phone_length;
ALTER TABLE tamaya.pickup_reservations ADD CONSTRAINT pickup_contact_phone_length CHECK (length(customer_phone)<=32);

-- A receipt can also contain the contact DTO, including staff mutation receipts.
-- Scrub these before member_id is detached by the existing foreign key.
CREATE OR REPLACE FUNCTION tamaya.anonymize_commerce_member() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, tamaya AS $$
BEGIN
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
-- Old detached orders may have cached staff receipts from before contact erasure.
UPDATE tamaya.idempotency i
  SET response=i.response || '{"customerName":"","customerPhone":"","note":"","customer":null}'::jsonb
  FROM tamaya.pickup_reservations r
  WHERE r.member_id IS NULL AND i.store_id=r.store_id AND i.response->>'id'=r.id::text;
UPDATE tamaya.pickup_reservations SET customer_name='',customer_phone='',note=''
  WHERE member_id IS NULL AND (customer_name<>'' OR customer_phone<>'' OR note<>'');
INSERT INTO tamaya.schema_migrations(version) VALUES(5) ON CONFLICT DO NOTHING;
COMMIT;
