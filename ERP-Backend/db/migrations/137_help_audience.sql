-- Who each help article is for, so every portal shows only its own. Existing articles were seen by school
-- administrators only, and stay that way.

ALTER TABLE public.kb_items
    ADD COLUMN IF NOT EXISTS audience TEXT[] NOT NULL DEFAULT ARRAY['school_admin']
    CONSTRAINT kb_items_audience_known
    CHECK (cardinality(audience) > 0 AND audience <@ ARRAY['school_admin', 'staff', 'parent', 'applicant', 'management']);
