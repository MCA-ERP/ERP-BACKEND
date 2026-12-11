-- Indexes for the queries every page makes.
--
-- Almost every query filters by school (institution_id) first, and most per-student reads filter by student_id. A table
-- with no index starting with the column is read in full for each of those queries: harmless with a few hundred rows,
-- slow with millions. This adds, only where one is missing:
--   1. an index on institution_id for every table that has the column;
--   2. an index on every column that points at a student, a person with a login, a parent, a class or a section.
-- Nothing is changed or removed. The indexes are built inside the migration's transaction, which is fine while the
-- tables are small; for a very large table, create the index with CREATE INDEX CONCURRENTLY by hand instead.

DO $$
DECLARE
    t RECORD;
BEGIN
    FOR t IN
        SELECT c.table_name
        FROM information_schema.columns c
        JOIN information_schema.tables tb ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name AND tb.table_type = 'BASE TABLE'
        WHERE c.table_schema = 'public' AND c.column_name = 'institution_id'
          AND NOT EXISTS (
              SELECT 1 FROM pg_index i
              JOIN pg_class r ON r.oid = i.indrelid AND r.relnamespace = 'public'::regnamespace AND r.relname = c.table_name
              WHERE i.indkey[0] = (SELECT attnum FROM pg_attribute WHERE attrelid = r.oid AND attname = 'institution_id'))
    LOOP
        EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON public.%I (institution_id)', left('idx_' || t.table_name, 56) || '_inst', t.table_name);
    END LOOP;
END;
$$;

DO $$
DECLARE
    f RECORD;
BEGIN
    FOR f IN
        SELECT cl.relname AS tbl, a.attname AS col
        FROM pg_constraint con
        JOIN pg_class cl ON cl.oid = con.conrelid AND cl.relkind = 'r'
        JOIN pg_class ref ON ref.oid = con.confrelid
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
        WHERE con.contype = 'f' AND con.connamespace = 'public'::regnamespace AND array_length(con.conkey, 1) = 1
          AND ref.relnamespace = 'public'::regnamespace AND ref.relname IN ('students', 'user_profiles', 'guardians', 'grades', 'sections')
          AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = con.conrelid AND i.indkey[0] = con.conkey[1])
    LOOP
        EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON public.%I (%I)', left('idx_' || f.tbl || '_' || f.col, 63), f.tbl, f.col);
    END LOOP;
END;
$$;
