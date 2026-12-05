BEGIN;

-- G37 (DEPLOY D10): the append-only logs are copied off the instance, to
-- CloudWatch Logs, by the worker's audit_ship job. Each organisation's rows
-- go in its own tenant transaction, under RLS.
--
-- The cursor is SYNC's (000049): every log row carries the id of the
-- transaction that wrote it, and a batch takes only rows whose xid is below
-- its snapshot's xmin. Every transaction below xmin has finished, so a slow
-- commit holds the cursor back and is never passed.

CREATE FUNCTION audit_ship_tables() RETURNS text[]
    LANGUAGE sql IMMUTABLE
    AS $$ SELECT ARRAY['audit_export_downloads', 'evidence_access_log', 'file_access_log'] $$;

-- A row's ship_xid is always its own transaction's, whatever the insert
-- says: nobody can write a row below the cursor and have it never shipped.
CREATE FUNCTION audit_ship_stamp() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
        NEW.ship_xid := pg_current_xact_id();
        RETURN NEW;
    END
    $$;

DO $$
DECLARE
    t text;
BEGIN
    FOREACH t IN ARRAY audit_ship_tables() LOOP
        EXECUTE format('ALTER TABLE %I ADD COLUMN ship_xid xid8 NOT NULL DEFAULT pg_current_xact_id()', t);
        EXECUTE format('CREATE INDEX %I ON %I (org_id, ship_xid)', t || '_ship_idx', t);
        EXECUTE format('CREATE TRIGGER %I BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION audit_ship_stamp()', t || '_ship_stamp', t);
    END LOOP;
END
$$;

-- What was shipped: one row per batch, per organisation and table. The
-- cursor is the newest to_xid. Append-only for every role.
CREATE TABLE audit_log_shipments (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    org_id       uuid NOT NULL REFERENCES organisations (id),
    table_name   text NOT NULL CHECK (table_name = ANY (audit_ship_tables())),
    from_xid     xid8 NOT NULL,
    to_xid       xid8 NOT NULL,
    row_count    integer NOT NULL CHECK (row_count > 0),
    batch_sha256 bytea NOT NULL CHECK (octet_length(batch_sha256) = 32),
    -- Where the copy went: the log group and stream.
    destination  text NOT NULL CHECK (octet_length(destination) BETWEEN 1 AND 512),
    shipped_at   timestamptz NOT NULL DEFAULT clock_timestamp(),

    -- Two shippers recording the same window: the second fails.
    CONSTRAINT audit_log_shipments_once UNIQUE (org_id, table_name, from_xid),
    CONSTRAINT audit_log_shipments_forward CHECK (to_xid > from_xid)
);

CREATE INDEX audit_log_shipments_cursor_idx ON audit_log_shipments (org_id, table_name, to_xid);

-- One message per row of the tenant's p_table with p_from <= ship_xid < p_to,
-- in (ship_xid, id) order: the whole row as JSON, with its table. This is
-- what CloudWatch holds, and what a shipment's hash covers.
CREATE FUNCTION audit_ship_batch(p_table text, p_from xid8, p_to xid8) RETURNS TABLE (message text)
    LANGUAGE plpgsql STABLE
    AS $$
    BEGIN
        IF NOT p_table = ANY (audit_ship_tables()) THEN
            RAISE EXCEPTION 'not a shipped log: %', p_table USING ERRCODE = 'invalid_parameter_value';
        END IF;
        RETURN QUERY EXECUTE format(
            'SELECT jsonb_build_object(''table'', %L, ''row'', to_jsonb(t))::text FROM %I t
             WHERE t.org_id = app_org_id() AND t.ship_xid >= $1 AND t.ship_xid < $2
             ORDER BY t.ship_xid, t.id', p_table, p_table)
            USING p_from, p_to;
    END
    $$;

-- A batch's row count and SHA-256: of its messages joined by newlines, as
-- UTF-8. Anyone can recompute it from the table to check a shipment, or a
-- CloudWatch copy against the database.
CREATE FUNCTION audit_ship_digest(p_table text, p_from xid8, p_to xid8, OUT row_count integer, OUT sha256 bytea)
    LANGUAGE sql STABLE
    AS $$
        SELECT count(*)::integer, sha256(convert_to(coalesce(string_agg(b.message, E'\n' ORDER BY b.ord), ''), 'UTF8'))
        FROM audit_ship_batch(p_table, p_from, p_to) WITH ORDINALITY AS b(message, ord)
    $$;

-- The tenant's next window of p_table: from the cursor up to the snapshot's
-- xmin, cut short after about p_rows rows, always between two transactions
-- (one transaction's rows are never split: a batch can hold more than p_rows
-- when one transaction wrote more). NULLs when there is nothing to ship.
-- Read it in the same REPEATABLE READ snapshot as the batch.
CREATE FUNCTION audit_ship_window(p_table text, p_rows integer, OUT from_xid xid8, OUT to_xid xid8)
    LANGUAGE plpgsql STABLE
    AS $$
    DECLARE
        hi    xid8 := pg_snapshot_xmin(pg_current_snapshot());
        head  xid8;
        cut   xid8;
        win   text := 'FROM %I t WHERE t.org_id = app_org_id() AND t.ship_xid >= $1 AND t.ship_xid < $2';
    BEGIN
        IF NOT p_table = ANY (audit_ship_tables()) THEN
            RAISE EXCEPTION 'not a shipped log: %', p_table USING ERRCODE = 'invalid_parameter_value';
        END IF;
        IF p_rows < 1 THEN
            RAISE EXCEPTION 'p_rows must be positive' USING ERRCODE = 'invalid_parameter_value';
        END IF;
        from_xid := coalesce((SELECT s.to_xid FROM audit_log_shipments s
                              WHERE s.org_id = app_org_id() AND s.table_name = p_table
                              ORDER BY s.to_xid DESC LIMIT 1), '0'::xid8);
        EXECUTE format('SELECT t.ship_xid ' || win || ' ORDER BY t.ship_xid LIMIT 1', p_table) INTO head USING from_xid, hi;
        IF head IS NULL THEN
            from_xid := NULL;
            RETURN;
        END IF;
        -- The xid of the row after the first p_rows: the batch ends before it.
        EXECUTE format('SELECT t.ship_xid ' || win || ' ORDER BY t.ship_xid OFFSET $3 LIMIT 1', p_table) INTO cut USING from_xid, hi, p_rows;
        IF cut IS NULL THEN
            to_xid := hi;
        ELSIF cut > head THEN
            to_xid := cut;
        ELSE
            -- The first transaction alone has more than p_rows: all of it.
            EXECUTE format('SELECT t.ship_xid ' || win || ' AND t.ship_xid > $3 ORDER BY t.ship_xid LIMIT 1', p_table)
                INTO cut USING from_xid, hi, head;
            to_xid := coalesce(cut, hi);
        END IF;
    END
    $$;

-- A shipment is recorded only as what it is: it starts at the cursor, ends
-- no later than the oldest transaction still open (so nothing can still
-- arrive inside it), and its count and hash are its rows'. AFTER the insert,
-- so RLS answers a cross-tenant row first (M9).
CREATE FUNCTION audit_log_shipments_check() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    DECLARE
        cur xid8;
        d   record;
    BEGIN
        cur := coalesce((SELECT s.to_xid FROM audit_log_shipments s
                         WHERE s.org_id = NEW.org_id AND s.table_name = NEW.table_name AND s.id <> NEW.id
                         ORDER BY s.to_xid DESC LIMIT 1), '0'::xid8);
        IF NEW.from_xid <> cur THEN
            RAISE EXCEPTION 'a shipment of % starts where the last ended (%), not at %', NEW.table_name, cur, NEW.from_xid
                USING ERRCODE = 'check_violation';
        END IF;
        IF NEW.to_xid > pg_snapshot_xmin(pg_current_snapshot()) THEN
            RAISE EXCEPTION 'a shipment ends at or before the oldest open transaction'
                USING ERRCODE = 'check_violation';
        END IF;
        SELECT * INTO d FROM audit_ship_digest(NEW.table_name, NEW.from_xid, NEW.to_xid);
        IF d.row_count <> NEW.row_count OR d.sha256 <> NEW.batch_sha256 THEN
            RAISE EXCEPTION 'the shipment does not match its rows (% rows in the window)', d.row_count
                USING ERRCODE = 'check_violation';
        END IF;
        RETURN NULL;
    END
    $$;

CREATE FUNCTION audit_log_shipments_stamp() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
        NEW.shipped_at := clock_timestamp();
        RETURN NEW;
    END
    $$;

CREATE TRIGGER audit_log_shipments_stamp BEFORE INSERT ON audit_log_shipments
    FOR EACH ROW EXECUTE FUNCTION audit_log_shipments_stamp();
CREATE TRIGGER audit_log_shipments_check AFTER INSERT ON audit_log_shipments
    FOR EACH ROW EXECUTE FUNCTION audit_log_shipments_check();
CREATE TRIGGER audit_log_shipments_append_only BEFORE UPDATE OR DELETE ON audit_log_shipments
    FOR EACH ROW EXECUTE FUNCTION history_append_only();
CREATE TRIGGER audit_log_shipments_no_truncate BEFORE TRUNCATE ON audit_log_shipments
    FOR EACH STATEMENT EXECUTE FUNCTION history_append_only();

-- RLS binds the app only (000057): enabled, not forced.
ALTER TABLE audit_log_shipments ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant ON audit_log_shipments FOR ALL TO siteproof_app
    USING (org_id = app_org_id())
    WITH CHECK (org_id = app_org_id());
REVOKE UPDATE, DELETE, TRUNCATE ON audit_log_shipments FROM siteproof_app;

COMMIT;
