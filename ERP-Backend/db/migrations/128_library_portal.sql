-- ====================================================================
-- MIGRATION 128: LIBRARY PORTAL
-- What the Library portal records on top of the School Admin's library module: category class numbers and lending rule,
-- book ISBN and year, where each copy came from, copy conditions (reference only, damaged, lost) and the link from a
-- student's library fine to the Fee & Finance fine. Existing rows keep their meaning. Nothing is removed.
-- ====================================================================

ALTER TABLE public.lib_categories
    ADD COLUMN IF NOT EXISTS code        VARCHAR(8)   NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS class_no    VARCHAR(20)  NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS description VARCHAR(160) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS lending     VARCHAR(10)  NOT NULL DEFAULT 'Issue' CHECK (lending IN ('Issue', 'Reference'));

-- categories made before this get a code in name order, per school
WITH numbered AS (
    SELECT id, 'C' || lpad((row_number() OVER (PARTITION BY institution_id ORDER BY name))::text, 2, '0') AS new_code
    FROM public.lib_categories
)
UPDATE public.lib_categories c SET code = n.new_code FROM numbered n WHERE c.id = n.id AND c.code = '';

ALTER TABLE public.lib_books
    ADD COLUMN IF NOT EXISTS isbn     VARCHAR(20) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS pub_year INTEGER CHECK (pub_year BETWEEN 1000 AND 2100);

ALTER TABLE public.lib_copies
    ADD COLUMN IF NOT EXISTS source     VARCHAR(8)  NOT NULL DEFAULT '' CHECK (source IN ('', 'Purchase', 'Donation')),
    ADD COLUMN IF NOT EXISTS source_ref VARCHAR(80) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS added_on   DATE        NOT NULL DEFAULT CURRENT_DATE;
-- a copy can now be reference only, damaged or lost (marking a book lost needs this)
ALTER TABLE public.lib_copies ALTER COLUMN status TYPE VARCHAR(16);
ALTER TABLE public.lib_copies DROP CONSTRAINT IF EXISTS lib_copies_status_check;
ALTER TABLE public.lib_copies ADD CONSTRAINT lib_copies_status_check CHECK (status IN ('Available', 'Issued', 'Reference only', 'Damaged', 'Lost'));

-- a student's library fine is also a Fee & Finance fine, so it can be collected and accounted for in either place
ALTER TABLE public.lib_fines
    ADD COLUMN IF NOT EXISTS fee_fine_id UUID REFERENCES public.fee_fines(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS mode        VARCHAR(10) CHECK (mode IN ('Cash', 'UPI', 'Card', 'Cheque', 'Bank')),
    ADD COLUMN IF NOT EXISTS settled_on  DATE;
CREATE INDEX IF NOT EXISTS idx_lib_fines_school ON public.lib_fines (institution_id, status);
CREATE INDEX IF NOT EXISTS idx_lib_fines_fee ON public.lib_fines (fee_fine_id) WHERE fee_fine_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_lib_copies_book ON public.lib_copies (book_id);

-- SMS and WhatsApp templates for library reminders. They send only once the platform team adds the provider's template
-- id (Super Admin > Communication) and the provider keys are set.
INSERT INTO public.message_templates (name, key, channel, body, is_active)
SELECT t.name, 'library_reminder', t.channel, '{{school_name}}: {{message}}', TRUE
FROM (VALUES ('Library reminder (SMS)', 'sms'), ('Library reminder (WhatsApp)', 'whatsapp')) AS t(name, channel)
WHERE NOT EXISTS (SELECT 1 FROM public.message_templates m WHERE m.key = 'library_reminder' AND m.channel = t.channel);

-- The Librarian role is limited to a list of modules (role_modules). Add the AI assistant and WhatsApp, which show when
-- the school's plan includes them. Roles with no list need nothing.
INSERT INTO public.role_modules (role_id, module_code)
SELECT r.id, m.code FROM public.roles r
CROSS JOIN public.modules m
WHERE r.name = 'Librarian' AND m.code IN ('employee_self_service', 'school_assistant', 'sms_whatsapp', 'whatsapp')
  AND EXISTS (SELECT 1 FROM public.role_modules rm WHERE rm.role_id = r.id)
ON CONFLICT DO NOTHING;
