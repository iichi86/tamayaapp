-- Optional birthday month and one birthday coupon per member/Japan calendar year.
-- Apply using the database owner. No customer balances or existing coupons change.
BEGIN;

CREATE TABLE IF NOT EXISTS tamaya.member_birthdays (
  store_id text NOT NULL,
  member_id uuid NOT NULL,
  birth_month smallint NOT NULL CHECK (birth_month BETWEEN 1 AND 12),
  registered_at timestamptz NOT NULL,
  accepted_terms_version text NOT NULL CHECK (length(accepted_terms_version) BETWEEN 1 AND 128),
  accepted_privacy_version text NOT NULL CHECK (length(accepted_privacy_version) BETWEEN 1 AND 128),
  PRIMARY KEY (store_id, member_id),
  FOREIGN KEY (store_id, member_id) REFERENCES tamaya.members(store_id, id) ON DELETE CASCADE
);

-- Composite references bind the coupon to the same store AND member. Deferring
-- the reference permits member deletion to remove its annual issue while the
-- historical coupon's member_id is anonymized by the existing member FK.
CREATE UNIQUE INDEX IF NOT EXISTS coupons_store_member_id_unique ON tamaya.coupons(store_id, member_id, id);
CREATE TABLE IF NOT EXISTS tamaya.birthday_coupon_issues (
  store_id text NOT NULL,
  member_id uuid NOT NULL,
  issue_year smallint NOT NULL CHECK (issue_year BETWEEN 2000 AND 9999),
  coupon_id uuid NOT NULL UNIQUE,
  issued_at timestamptz NOT NULL,
  PRIMARY KEY (store_id, member_id, issue_year),
  FOREIGN KEY (store_id, member_id) REFERENCES tamaya.members(store_id, id) ON DELETE CASCADE,
  -- Deleting only the coupon must not reset the annual entitlement.
  FOREIGN KEY (store_id, member_id, coupon_id) REFERENCES tamaya.coupons(store_id, member_id, id)
    ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED
);

ALTER TABLE tamaya.member_birthdays ENABLE ROW LEVEL SECURITY;
ALTER TABLE tamaya.member_birthdays FORCE ROW LEVEL SECURITY;
ALTER TABLE tamaya.birthday_coupon_issues ENABLE ROW LEVEL SECURITY;
ALTER TABLE tamaya.birthday_coupon_issues FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS server_access ON tamaya.member_birthdays;
CREATE POLICY server_access ON tamaya.member_birthdays TO tamaya_api USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS server_access ON tamaya.birthday_coupon_issues;
CREATE POLICY server_access ON tamaya.birthday_coupon_issues TO tamaya_api USING (true) WITH CHECK (true);
REVOKE ALL ON tamaya.member_birthdays, tamaya.birthday_coupon_issues FROM PUBLIC;
DO $$ DECLARE r text; BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=r) THEN
      EXECUTE format('REVOKE ALL ON tamaya.member_birthdays, tamaya.birthday_coupon_issues FROM %I', r);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON tamaya.member_birthdays, tamaya.birthday_coupon_issues TO tamaya_api;

INSERT INTO tamaya.schema_migrations(version) VALUES(7) ON CONFLICT DO NOTHING;
COMMIT;
