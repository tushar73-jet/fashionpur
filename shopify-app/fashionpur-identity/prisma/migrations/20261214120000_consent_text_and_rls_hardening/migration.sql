-- Non-destructive hardening: add optional consentText for auditability
-- and enable Row Level Security on all identity tables to prevent accidental
-- exposure via Supabase PostgREST anon/authenticated roles.
ALTER TABLE "MarketingConsent" ADD COLUMN IF NOT EXISTS "consentText" TEXT;

CREATE INDEX IF NOT EXISTS "CustomerCart_status_lastActivityAt_idx"
  ON "CustomerCart"("status", "lastActivityAt");

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'Session',
    'IdentityCustomer',
    'IdentityLoginHandoff',
    'IdentitySession',
    'OtpChallenge',
    'MarketingConsent',
    'CustomerAddress',
    'CustomerCart',
    'CustomerCartLine',
    'CustomerOrder'
  ]
  LOOP
    EXECUTE format('ALTER TABLE "public".%I ENABLE ROW LEVEL SECURITY', tbl);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      EXECUTE format('REVOKE ALL ON TABLE "public".%I FROM anon', tbl);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      EXECUTE format('REVOKE ALL ON TABLE "public".%I FROM authenticated', tbl);
    END IF;
  END LOOP;
END $$;
