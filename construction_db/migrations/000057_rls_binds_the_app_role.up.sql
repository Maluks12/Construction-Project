BEGIN;

-- DEPLOY D1. Production's migration owner is not a superuser (RDS's master
-- user is rds_superuser: NOSUPERUSER, and BYPASSRLS can't be granted by it).
-- FORCE made RLS bind that owner too. The owner inherits siteproof_app
-- (000008), so the policies apply to it as to the app: SECURITY DEFINER code
-- saw only the current tenant's rows. Code that runs before a tenant is known
-- saw nothing: refresh (sessions), invite links (invitations), login (users,
-- 000058) and the worker's organisation list (organisations).
--
-- Without FORCE the owner bypasses RLS as owner, as the superuser always did
-- locally, while siteproof_app owns nothing and stays bound by every policy.
-- TestRLSCoverage now refuses a forced table and a privileged app role.
DO $$
DECLARE
    t regclass;
BEGIN
    FOR t IN
        SELECT c.oid::regclass FROM pg_class c
        WHERE c.relnamespace = 'public'::regnamespace AND c.relforcerowsecurity
    LOOP
        EXECUTE format('ALTER TABLE %s NO FORCE ROW LEVEL SECURITY', t);
    END LOOP;
END
$$;

COMMIT;
