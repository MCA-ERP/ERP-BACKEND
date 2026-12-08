-- A school's own public website: the template it chose, the draft it is editing and the copy that is published.
-- One row per school. Nothing existing changes. The table is closed to the public keys: only the API reads it, and the
-- public address returns the published copy alone.

CREATE TABLE IF NOT EXISTS public.school_websites (
    institution_id UUID PRIMARY KEY REFERENCES public.institutions(id) ON DELETE CASCADE,
    slug           VARCHAR(40) NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'),
    template       VARCHAR(10) NOT NULL DEFAULT 'classic' CHECK (template IN ('classic', 'modern', 'bright')),
    draft          JSONB NOT NULL DEFAULT '{}'::jsonb,
    published      JSONB,
    published_at   TIMESTAMPTZ,
    updated_by     UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.school_websites ENABLE ROW LEVEL SECURITY;
