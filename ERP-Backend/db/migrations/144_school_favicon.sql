-- The small icon a school's browser tab shows, uploaded by the platform team.
ALTER TABLE public.school_profile ADD COLUMN IF NOT EXISTS favicon TEXT;
