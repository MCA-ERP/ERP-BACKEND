-- Management portal, second part: what each management role may see, and the group's own records that no school portal
-- keeps (staff moves, between-entity items, capital projects, shared services, central contracts, the approval matrix and
-- yearly targets). Nothing is removed and no school record changes shape. New tables are closed to the public keys.

-- ── management roles: which role a login holds, and how wide each role sees ──
ALTER TABLE public.edu_group_members
    ADD COLUMN IF NOT EXISTS role_key        VARCHAR(10) NOT NULL DEFAULT 'chairman' CHECK (role_key IN ('chairman', 'ceo', 'cfo', 'academic', 'dean', 'trustee')),
    ADD COLUMN IF NOT EXISTS legal_entity_id UUID REFERENCES public.edu_legal_entities(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS public.edu_role_scopes (
    group_id   UUID NOT NULL REFERENCES public.edu_groups(id) ON DELETE CASCADE,
    role_key   VARCHAR(10) NOT NULL CHECK (role_key IN ('ceo', 'cfo', 'academic', 'dean', 'trustee')),
    scope      VARCHAR(10) NOT NULL CHECK (scope IN ('group', 'schools', 'colleges', 'entity')),
    changed_by UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (group_id, role_key)
);

-- ── trustee statements: the registrations and audit of each legal entity ──
ALTER TABLE public.edu_legal_entities
    ADD COLUMN IF NOT EXISTS pan          VARCHAR(10) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS reg_valid_to INTEGER CHECK (reg_valid_to BETWEEN 2000 AND 2100),
    ADD COLUMN IF NOT EXISTS audit_year   VARCHAR(12) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS audit_status VARCHAR(6) CHECK (audit_status IN ('Due', 'Filed')),
    ADD COLUMN IF NOT EXISTS audit_due    DATE,
    ADD COLUMN IF NOT EXISTS spent_pct    INTEGER CHECK (spent_pct BETWEEN 0 AND 100);

-- ── yearly targets for the branch scorecard ──
ALTER TABLE public.edu_groups
    ADD COLUMN IF NOT EXISTS target_fee_pct        INTEGER CHECK (target_fee_pct BETWEEN 0 AND 100),
    ADD COLUMN IF NOT EXISTS target_attendance_pct INTEGER CHECK (target_attendance_pct BETWEEN 0 AND 100),
    ADD COLUMN IF NOT EXISTS target_average_pct    INTEGER CHECK (target_average_pct BETWEEN 0 AND 100),
    ADD COLUMN IF NOT EXISTS targets_set_on        DATE;

CREATE TABLE IF NOT EXISTS public.edu_targets (
    group_id         UUID NOT NULL REFERENCES public.edu_groups(id) ON DELETE CASCADE,
    institution_name VARCHAR(160) NOT NULL,
    students         INTEGER CHECK (students >= 0),
    fees_pct         INTEGER CHECK (fees_pct BETWEEN 0 AND 100),
    result_pct       INTEGER CHECK (result_pct BETWEEN 0 AND 100),
    surplus_pct      INTEGER CHECK (surplus_pct BETWEEN -100 AND 100),
    PRIMARY KEY (group_id, institution_name)
);

CREATE TABLE IF NOT EXISTS public.edu_staff_moves (
    id               UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    group_id         UUID NOT NULL REFERENCES public.edu_groups(id) ON DELETE CASCADE,
    staff_name       VARCHAR(120) NOT NULL,
    role_title       VARCHAR(80) NOT NULL,
    from_institution UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    to_institution   UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    move_type        VARCHAR(80) NOT NULL,
    from_date        DATE NOT NULL,
    status           VARCHAR(10) NOT NULL DEFAULT 'Requested' CHECK (status IN ('Requested', 'Approved')),
    requested_by     UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    requested_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    approved_by      UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    approved_at      TIMESTAMPTZ,
    CHECK (from_institution <> to_institution)
);

-- what one legal entity owes or charges another; each side's own figure, so a difference shows
CREATE TABLE IF NOT EXISTS public.edu_intercompany (
    id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    group_id    UUID NOT NULL REFERENCES public.edu_groups(id) ON DELETE CASCADE,
    kind        VARCHAR(16) NOT NULL CHECK (kind IN ('Loan', 'Interest', 'Shared services', 'Other')),
    from_entity UUID NOT NULL REFERENCES public.edu_legal_entities(id) ON DELETE CASCADE,
    to_entity   UUID NOT NULL REFERENCES public.edu_legal_entities(id) ON DELETE CASCADE,
    what        VARCHAR(200) NOT NULL,
    from_amount BIGINT NOT NULL CHECK (from_amount >= 0),
    to_amount   BIGINT NOT NULL CHECK (to_amount >= 0),
    on_date     DATE NOT NULL,
    created_by  UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (from_entity <> to_entity)
);

CREATE TABLE IF NOT EXISTS public.edu_projects (
    id                UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    group_id          UUID NOT NULL REFERENCES public.edu_groups(id) ON DELETE CASCADE,
    title             VARCHAR(160) NOT NULL,
    institution_name  VARCHAR(160) NOT NULL DEFAULT '',   -- empty: the whole group
    budget            BIGINT NOT NULL CHECK (budget >= 0),
    spent             BIGINT NOT NULL DEFAULT 0 CHECK (spent >= 0),
    progress          INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
    milestone         VARCHAR(120) NOT NULL DEFAULT '',
    milestone_on      DATE,
    status            VARCHAR(10) NOT NULL DEFAULT 'Planning' CHECK (status IN ('Planning', 'On track', 'At risk', 'Delayed', 'Completed')),
    loan_pct          INTEGER NOT NULL DEFAULT 0 CHECK (loan_pct BETWEEN 0 AND 100),
    adds_seats        INTEGER NOT NULL DEFAULT 0 CHECK (adds_seats >= 0),
    ready_year        INTEGER CHECK (ready_year BETWEEN 2000 AND 2100),
    recovery_asked_on DATE,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.edu_shared_services (
    id            UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    group_id      UUID NOT NULL REFERENCES public.edu_groups(id) ON DELETE CASCADE,
    title         VARCHAR(120) NOT NULL,
    yearly_cost   BIGINT NOT NULL CHECK (yearly_cost >= 0),
    yearly_saving BIGINT NOT NULL DEFAULT 0 CHECK (yearly_saving >= 0),
    basis         VARCHAR(20) NOT NULL CHECK (basis IN ('Students', 'Staff', 'Admission seats', 'Bus riders', 'Equal shares')),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (group_id, title)
);

CREATE TABLE IF NOT EXISTS public.edu_contracts (
    id                 UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    group_id           UUID NOT NULL REFERENCES public.edu_groups(id) ON DELETE CASCADE,
    category           VARCHAR(100) NOT NULL,
    vendor             VARCHAR(120) NOT NULL,
    covers             VARCHAR(16) NOT NULL DEFAULT 'All institutions' CHECK (covers IN ('All institutions', 'All schools', 'All colleges')),
    value_year         BIGINT NOT NULL CHECK (value_year >= 0),
    saving_pct         NUMERIC(4, 1) NOT NULL DEFAULT 0 CHECK (saving_pct BETWEEN 0 AND 100),
    valid_until        DATE NOT NULL,
    renewal_started_on DATE,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (group_id, category, vendor)
);

CREATE TABLE IF NOT EXISTS public.edu_approval_matrix (
    group_id       UUID NOT NULL REFERENCES public.edu_groups(id) ON DELETE CASCADE,
    row_key        VARCHAR(12) NOT NULL CHECK (row_key IN ('upto50k', 'upto5l', 'upto50l', 'above50l', 'capital', 'concession')),
    first_approver VARCHAR(40) NOT NULL,
    final_approver VARCHAR(40) NOT NULL,
    saved_by       UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    saved_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (group_id, row_key)
);

ALTER TABLE public.edu_role_scopes      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.edu_targets          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.edu_staff_moves      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.edu_intercompany     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.edu_projects         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.edu_shared_services  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.edu_contracts        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.edu_approval_matrix  ENABLE ROW LEVEL SECURITY;
