BEGIN;

DROP TABLE audit_log_shipments;
DROP FUNCTION audit_log_shipments_check();
DROP FUNCTION audit_log_shipments_stamp();
DROP FUNCTION audit_ship_window(text, integer);
DROP FUNCTION audit_ship_digest(text, xid8, xid8);
DROP FUNCTION audit_ship_batch(text, xid8, xid8);

DO $$
DECLARE
    t text;
BEGIN
    FOREACH t IN ARRAY audit_ship_tables() LOOP
        EXECUTE format('DROP TRIGGER %I ON %I', t || '_ship_stamp', t);
        EXECUTE format('ALTER TABLE %I DROP COLUMN ship_xid', t);
    END LOOP;
END
$$;

DROP FUNCTION audit_ship_stamp();
DROP FUNCTION audit_ship_tables();

COMMIT;
