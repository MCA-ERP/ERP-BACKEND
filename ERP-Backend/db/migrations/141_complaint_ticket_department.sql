-- Complaints and help-desk tickets record the department they belong to; a ticket can also carry the raiser's phone.
ALTER TABLE public.fo_complaints ADD COLUMN IF NOT EXISTS department VARCHAR(60) NOT NULL DEFAULT '';
ALTER TABLE public.hd_tickets ADD COLUMN IF NOT EXISTS department VARCHAR(60) NOT NULL DEFAULT '';
ALTER TABLE public.hd_tickets ADD COLUMN IF NOT EXISTS raised_by_phone VARCHAR(30);
