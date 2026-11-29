-- Parent portal pages: the parent's note on the holistic card, which arrival alerts a parent wants, school store orders
-- paid online, and a supporting document on a fee concession request. Every new table is closed to the public keys (RLS on,
-- no policy): only the backend reads and writes them.

ALTER TABLE public.holistic_cards
    ADD COLUMN IF NOT EXISTS student_reflection VARCHAR(1000) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS parent_note VARCHAR(1000) NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS public.parent_alert_prefs (
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    student_id     UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    profile_id     UUID NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
    prefs          JSONB NOT NULL DEFAULT '{}',
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (student_id, profile_id)
);
ALTER TABLE public.parent_alert_prefs ENABLE ROW LEVEL SECURITY;

-- one row per online checkout: the bill is made only after the payment gateway confirms the money
CREATE TABLE IF NOT EXISTS public.parent_store_orders (
    id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    student_id     UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    item_id        UUID NOT NULL REFERENCES public.inv_items(id) ON DELETE CASCADE,
    amount         INTEGER NOT NULL CHECK (amount > 0),
    order_id       VARCHAR(60) NOT NULL UNIQUE,
    payment_id     VARCHAR(60),
    status         VARCHAR(8) NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Paid', 'Failed')),
    bill_id        UUID REFERENCES public.store_bills(id) ON DELETE SET NULL,
    created_by     UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_parent_store_orders_student ON public.parent_store_orders (institution_id, student_id);
ALTER TABLE public.parent_store_orders ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.fee_concessions
    ADD COLUMN IF NOT EXISTS attachment_path VARCHAR(300),
    ADD COLUMN IF NOT EXISTS attachment_name VARCHAR(120);
