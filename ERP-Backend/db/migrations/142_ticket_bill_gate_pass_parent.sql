-- Help desk: who fixed a ticket, and the vendor's bill. Front office gate passes: the student, class, section and admission
-- number, the kind of leave, the time back, and a wait for the parent's yes or no.
ALTER TABLE public.hd_tickets
    ADD COLUMN IF NOT EXISTS worked_by       VARCHAR(10) CHECK (worked_by IN ('In-house', 'Vendor')),
    ADD COLUMN IF NOT EXISTS resolution_note VARCHAR(300),
    ADD COLUMN IF NOT EXISTS bill_name       VARCHAR(100),
    ADD COLUMN IF NOT EXISTS bill_path       VARCHAR(200);

ALTER TABLE public.fo_gate_passes
    ADD COLUMN IF NOT EXISTS student_id   UUID REFERENCES public.students(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS section      VARCHAR(30),
    ADD COLUMN IF NOT EXISTS admission_no VARCHAR(40),
    ADD COLUMN IF NOT EXISTS pass_kind    VARCHAR(20) NOT NULL DEFAULT 'Early leave' CHECK (pass_kind IN ('Early leave', 'Short leave', 'Hostel leave')),
    ADD COLUMN IF NOT EXISTS in_time      TIME,
    ADD COLUMN IF NOT EXISTS gate_pass_id UUID;

ALTER TABLE public.fo_gate_passes DROP CONSTRAINT IF EXISTS fo_gate_passes_status_check;
ALTER TABLE public.fo_gate_passes ADD CONSTRAINT fo_gate_passes_status_check
    CHECK (status IN ('Awaiting parent', 'Pending approval', 'Expected', 'Left', 'Out', 'Returned', 'Rejected'));
CREATE INDEX IF NOT EXISTS idx_fo_gate_student ON public.fo_gate_passes (student_id) WHERE student_id IS NOT NULL;
