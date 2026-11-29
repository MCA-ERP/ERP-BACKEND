-- ====================================================================
-- MIGRATION 129: LIBRARY DESKS
-- What the issue, return and fine desks record: the renewal, damage and unpaid-fine rules, the condition a book came
-- back in, why a fine was waived and who took it, and reminders sent to staff borrowers. Existing rows keep their
-- meaning. Nothing is removed.
-- ====================================================================

ALTER TABLE public.lib_settings
    -- days a renewal adds; empty means one more full loan period, as before
    ADD COLUMN IF NOT EXISTS renew_days  INTEGER CHECK (renew_days BETWEEN 1 AND 365),
    -- new issues stop when unpaid fines are more than this; empty means any unpaid fine, as before
    ADD COLUMN IF NOT EXISTS fine_limit  INTEGER CHECK (fine_limit BETWEEN 0 AND 100000),
    ADD COLUMN IF NOT EXISTS damaged_pct INTEGER NOT NULL DEFAULT 50 CHECK (damaged_pct BETWEEN 0 AND 100);

ALTER TABLE public.lib_issues
    ADD COLUMN IF NOT EXISTS return_condition VARCHAR(8) CHECK (return_condition IN ('Good', 'Damaged'));

ALTER TABLE public.lib_fines
    ADD COLUMN IF NOT EXISTS waive_reason VARCHAR(80),
    ADD COLUMN IF NOT EXISTS settled_by   UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS public.lib_staff_reminders (
    id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    staff_id       UUID NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
    issue_id       UUID NOT NULL REFERENCES public.lib_issues(id) ON DELETE CASCADE,
    sent_on        DATE NOT NULL DEFAULT CURRENT_DATE,
    kind           VARCHAR(8) NOT NULL CHECK (kind IN ('overdue', 'due')),
    channel        VARCHAR(12) NOT NULL DEFAULT 'App',
    body           VARCHAR(500) NOT NULL,
    delivered      BOOLEAN NOT NULL DEFAULT FALSE,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (issue_id, sent_on)
);
CREATE INDEX IF NOT EXISTS idx_lib_staff_reminders_school ON public.lib_staff_reminders (institution_id, sent_on DESC);
ALTER TABLE public.lib_staff_reminders ENABLE ROW LEVEL SECURITY;
