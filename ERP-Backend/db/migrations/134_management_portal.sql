-- Management portal: education groups that link separate schools for a chairman / management committee. Only the
-- platform team (Super Admin) creates groups, links schools and creates management logins. Nothing is removed, and no
-- school record changes shape. Every new table is closed to the public keys (RLS on, no policy).

-- ── the management role: no school, no permissions; the server lets it call only the management and sign-in routes ──
INSERT INTO public.roles (name, display_name, description, is_system_default, scope, data_scope)
VALUES ('GroupManagement', 'Management / Chairman', 'Management portal: totals across the schools of one education group', TRUE, 'platform', 'school')
ON CONFLICT (name) DO NOTHING;

-- ── groups, their legal entities, member schools and management logins ──
CREATE TABLE IF NOT EXISTS public.edu_groups (
    id         UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name       VARCHAR(160) NOT NULL UNIQUE,
    status     VARCHAR(8) NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Inactive')),
    -- the fee rules the group sets; a rule left empty is not shown
    fee_cap_pct    INTEGER CHECK (fee_cap_pct BETWEEN 0 AND 100),
    late_grace     INTEGER CHECK (late_grace BETWEEN 0 AND 60),
    late_per_day   INTEGER CHECK (late_per_day BETWEEN 0 AND 100000),
    late_max       INTEGER CHECK (late_max BETWEEN 0 AND 10000000),
    sibling_pct    INTEGER CHECK (sibling_pct BETWEEN 0 AND 50),
    staff_pct      INTEGER CHECK (staff_pct BETWEEN 0 AND 100),
    instalment_dates JSONB,
    created_by UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.edu_legal_entities (
    id         UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    group_id   UUID NOT NULL REFERENCES public.edu_groups(id) ON DELETE CASCADE,
    name       VARCHAR(160) NOT NULL,
    kind       VARCHAR(10) NOT NULL DEFAULT 'Trust' CHECK (kind IN ('Trust', 'Society', 'Company')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (group_id, name)
);

-- a school belongs to at most one group; branches that share an institution name show as one institution
CREATE TABLE IF NOT EXISTS public.edu_group_schools (
    institution_id   UUID PRIMARY KEY REFERENCES public.institutions(id) ON DELETE CASCADE,
    group_id         UUID NOT NULL REFERENCES public.edu_groups(id) ON DELETE CASCADE,
    legal_entity_id  UUID REFERENCES public.edu_legal_entities(id) ON DELETE SET NULL,
    institution_name VARCHAR(160) NOT NULL,
    kind             VARCHAR(8) NOT NULL DEFAULT 'School' CHECK (kind IN ('School', 'College')),
    added_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_edu_group_schools_group ON public.edu_group_schools (group_id);

CREATE TABLE IF NOT EXISTS public.edu_group_members (
    profile_id UUID PRIMARY KEY REFERENCES public.user_profiles(id) ON DELETE CASCADE,
    group_id   UUID NOT NULL REFERENCES public.edu_groups(id) ON DELETE CASCADE,
    title      VARCHAR(60) NOT NULL DEFAULT 'Chairman',
    added_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_edu_group_members_group ON public.edu_group_members (group_id);

-- ── group policies and which school has adopted each ──
CREATE TABLE IF NOT EXISTS public.edu_policies (
    id         UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    group_id   UUID NOT NULL REFERENCES public.edu_groups(id) ON DELETE CASCADE,
    title      VARCHAR(160) NOT NULL,
    note       VARCHAR(500) NOT NULL DEFAULT '',
    issued_on  DATE NOT NULL DEFAULT CURRENT_DATE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (group_id, title)
);
CREATE TABLE IF NOT EXISTS public.edu_policy_adoptions (
    policy_id      UUID NOT NULL REFERENCES public.edu_policies(id) ON DELETE CASCADE,
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    adopted_on     DATE NOT NULL DEFAULT CURRENT_DATE,
    adopted_by     UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    PRIMARY KEY (policy_id, institution_id)
);

-- the yearly fee increase cap has no setting in a school, so that it was applied is recorded here
CREATE TABLE IF NOT EXISTS public.edu_fee_cap_adoptions (
    group_id       UUID NOT NULL REFERENCES public.edu_groups(id) ON DELETE CASCADE,
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    cap_pct        INTEGER NOT NULL CHECK (cap_pct BETWEEN 0 AND 100),
    adopted_on     DATE NOT NULL DEFAULT CURRENT_DATE,
    adopted_by     UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    PRIMARY KEY (group_id, institution_id)
);

-- ── who is looking after a certificate's renewal ──
CREATE TABLE IF NOT EXISTS public.edu_assignments (
    document_id    UUID PRIMARY KEY REFERENCES public.school_documents(id) ON DELETE CASCADE,
    group_id       UUID NOT NULL REFERENCES public.edu_groups(id) ON DELETE CASCADE,
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    assignee_id    UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    assignee_name  VARCHAR(160) NOT NULL,
    note           VARCHAR(200) NOT NULL DEFAULT '',
    assigned_by    UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    assigned_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.edu_groups            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.edu_legal_entities    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.edu_group_schools     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.edu_group_members     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.edu_policies          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.edu_policy_adoptions  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.edu_fee_cap_adoptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.edu_assignments       ENABLE ROW LEVEL SECURITY;

-- ── one school's attendance month by month, counted in the database (a year of records is too many rows to send) ──
CREATE OR REPLACE FUNCTION public.edu_attendance_months(p_institution UUID, p_from DATE)
RETURNS TABLE (month TEXT, present BIGINT, total BIGINT)
LANGUAGE sql STABLE SET search_path = public AS $$
    SELECT to_char(att_date, 'YYYY-MM'),
           count(*) FILTER (WHERE status IN ('P', 'L', 'H')),
           count(*) FILTER (WHERE status <> 'V')
    FROM public.attendance_records
    WHERE institution_id = p_institution AND att_date >= p_from
    GROUP BY 1 ORDER BY 1
$$;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON FUNCTION public.edu_attendance_months(UUID, DATE) FROM PUBLIC, anon, authenticated;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        GRANT EXECUTE ON FUNCTION public.edu_attendance_months(UUID, DATE) TO service_role;
    END IF;
END;
$$;
