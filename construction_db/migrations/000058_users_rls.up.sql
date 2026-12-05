BEGIN;

-- DEPLOY d-usersrls. users has no org_id (a person may belong to several
-- organisations), so a buggy query could list every user's name, email and
-- mobile. Now the app sees a user who is itself, or who has a membership of
-- any status in the tenant organisation: names on records and in history stay
-- readable after a removal.
ALTER TABLE users ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_read ON users FOR SELECT TO siteproof_app
    USING (id = app_user_id()
           OR EXISTS (SELECT 1 FROM org_members m WHERE m.user_id = users.id AND m.org_id = app_org_id()));

-- Signup and invitations create users before their membership exists, so a
-- tenant is all that is required. They choose the id first: RETURNING would
-- need the new row to be visible already.
CREATE POLICY tenant_insert ON users FOR INSERT TO siteproof_app
    WITH CHECK (app_org_id() IS NOT NULL);

-- Only yourself: the invitee setting a password at accept.
CREATE POLICY self_update ON users FOR UPDATE TO siteproof_app
    USING (id = app_user_id())
    WITH CHECK (id = app_user_id());

-- Nothing deletes a user; rows are pinned by memberships and records.
REVOKE DELETE ON users FROM siteproof_app;

-- Login runs before any tenant is known: one user by email (case-insensitive)
-- or, without an email, by mobile, with only what checking a password needs.
CREATE FUNCTION login_user(p_email text, p_mobile text)
    RETURNS TABLE (id uuid, password_hash text, archived_at timestamptz)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path = pg_catalog, public
    AS $$
        SELECT u.id, u.password_hash, u.archived_at FROM users u
        WHERE p_email IS NOT NULL AND lower(u.email) = lower(p_email)
        UNION ALL
        SELECT u.id, u.password_hash, u.archived_at FROM users u
        WHERE p_email IS NULL AND u.mobile = p_mobile
    $$;

-- An invitation names a person who may already exist in another
-- organisation: the ids holding that email and that mobile (NULL if none),
-- nothing else about them.
CREATE FUNCTION user_ids_by_contact(p_email text, p_mobile text)
    RETURNS TABLE (by_email uuid, by_mobile uuid)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path = pg_catalog, public
    AS $$
        SELECT (SELECT u.id FROM users u WHERE lower(u.email) = lower(p_email)),
               (SELECT u.id FROM users u WHERE u.mobile = p_mobile)
    $$;

REVOKE ALL ON FUNCTION login_user(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION user_ids_by_contact(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION login_user(text, text) TO siteproof_app;
GRANT EXECUTE ON FUNCTION user_ids_by_contact(text, text) TO siteproof_app;

COMMIT;
