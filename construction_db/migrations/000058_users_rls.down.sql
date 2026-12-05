BEGIN;

DROP FUNCTION user_ids_by_contact(text, text);
DROP FUNCTION login_user(text, text);

GRANT DELETE ON users TO siteproof_app;

DROP POLICY self_update ON users;
DROP POLICY tenant_insert ON users;
DROP POLICY tenant_read ON users;
ALTER TABLE users DISABLE ROW LEVEL SECURITY;

COMMIT;
