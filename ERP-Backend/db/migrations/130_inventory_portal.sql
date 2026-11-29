-- ====================================================================
-- MIGRATION 130: INVENTORY & ASSETS PORTAL
-- What the Store & Assets In-charge portal records on top of the School Admin's inventory module: where an item is kept
-- and who supplies it, why stock was issued, the Fee & Finance bill raised for a goods receipt, asset serial numbers and
-- holders, repair requests (with their help desk ticket) and the collection of school store orders. Existing rows keep
-- their meaning. Nothing is removed.
-- ====================================================================

ALTER TABLE public.inv_items
    ADD COLUMN IF NOT EXISTS location    VARCHAR(60) NOT NULL DEFAULT 'Main store',
    ADD COLUMN IF NOT EXISTS supplier_id UUID REFERENCES public.inv_suppliers(id) ON DELETE SET NULL;

ALTER TABLE public.inv_issues
    ADD COLUMN IF NOT EXISTS purpose VARCHAR(160) NOT NULL DEFAULT '';

-- the bill Fee & Finance pays for what arrived
ALTER TABLE public.inv_grns
    ADD COLUMN IF NOT EXISTS expense_id UUID REFERENCES public.fee_expenses(id) ON DELETE SET NULL;

ALTER TABLE public.inv_assets
    ADD COLUMN IF NOT EXISTS serial_no    VARCHAR(60) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS custodian_id UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL;

-- a repair request is Open until someone takes it up
ALTER TABLE public.inv_maintenance
    ADD COLUMN IF NOT EXISTS location  VARCHAR(80)  NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS details   VARCHAR(300) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS ticket_id UUID REFERENCES public.hd_tickets(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS done_on   DATE;
ALTER TABLE public.inv_maintenance ALTER COLUMN status TYPE VARCHAR(16);
ALTER TABLE public.inv_maintenance DROP CONSTRAINT IF EXISTS inv_maintenance_status_check;
ALTER TABLE public.inv_maintenance ADD CONSTRAINT inv_maintenance_status_check CHECK (status IN ('Scheduled', 'Open', 'In progress', 'Done'));
CREATE UNIQUE INDEX IF NOT EXISTS idx_inv_maintenance_ticket ON public.inv_maintenance (ticket_id) WHERE ticket_id IS NOT NULL;

-- orders paid in the parent app wait at the store until they are handed over; earlier bills count as handed over
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'store_bills' AND column_name = 'collected_on') THEN
        ALTER TABLE public.store_bills ADD COLUMN collected_on DATE;
        UPDATE public.store_bills SET collected_on = sold_on;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_inv_grns_school ON public.inv_grns (institution_id, received_on DESC);
CREATE INDEX IF NOT EXISTS idx_inv_issues_school ON public.inv_issues (institution_id, issued_on DESC);
CREATE INDEX IF NOT EXISTS idx_inv_assets_holder ON public.inv_assets (institution_id, custodian_id);

-- The Store & Assets In-charge is limited to a list of modules (role_modules). Add their own leave, pay and claims, the
-- AI assistant and WhatsApp, which show when the school's plan includes them. Roles with no list need nothing.
INSERT INTO public.role_modules (role_id, module_code)
SELECT r.id, m.code FROM public.roles r
CROSS JOIN public.modules m
WHERE r.name = 'StoreIncharge' AND m.code IN ('employee_self_service', 'school_assistant', 'sms_whatsapp', 'whatsapp', 'hr_payroll')
  AND EXISTS (SELECT 1 FROM public.role_modules rm WHERE rm.role_id = r.id)
ON CONFLICT DO NOTHING;
