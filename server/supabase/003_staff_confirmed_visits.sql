-- Apply with the database owner before deploying amountless visit awards.
-- Existing amounts and daily uniqueness are preserved. NULL means no amount
-- was entered; the staff member confirms the qualifying purchase in person.
BEGIN;
ALTER TABLE tamaya.stamp_events ALTER COLUMN purchase_amount_yen DROP NOT NULL;
INSERT INTO tamaya.schema_migrations(version) VALUES (3) ON CONFLICT DO NOTHING;
COMMIT;
