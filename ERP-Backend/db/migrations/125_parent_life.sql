-- Parent portal: canteen wallet top-ups paid online and items a parent has blocked, notification choices, replies to
-- school events, and a prescription attached to a medication request. New tables are closed to the public keys (RLS on,
-- no policy): only the backend reads and writes them.

ALTER TABLE public.canteen_wallets
    ADD COLUMN IF NOT EXISTS blocked VARCHAR(200) NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS public.parent_topups (
    id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    student_id     UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    amount         INTEGER NOT NULL CHECK (amount > 0),
    order_id       VARCHAR(60) NOT NULL UNIQUE,
    payment_id     VARCHAR(60),
    status         VARCHAR(8) NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Paid', 'Failed')),
    paid_at        TIMESTAMPTZ,
    created_by     UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_parent_topups_student ON public.parent_topups (institution_id, student_id);
ALTER TABLE public.parent_topups ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.parent_notify_prefs (
    profile_id     UUID PRIMARY KEY REFERENCES public.user_profiles(id) ON DELETE CASCADE,
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    prefs          JSONB NOT NULL DEFAULT '{}',
    language       VARCHAR(20) NOT NULL DEFAULT 'English',
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE public.parent_notify_prefs ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.parent_event_replies (
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    event_id       UUID NOT NULL REFERENCES public.event_mgmt(id) ON DELETE CASCADE,
    student_id     UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    reply          VARCHAR(12) NOT NULL CHECK (reply IN ('Coming', 'Not coming', 'Registered')),
    created_by     UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    replied_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (event_id, student_id)
);
ALTER TABLE public.parent_event_replies ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.parent_requests
    ADD COLUMN IF NOT EXISTS attachment_path VARCHAR(300),
    ADD COLUMN IF NOT EXISTS attachment_name VARCHAR(120);
