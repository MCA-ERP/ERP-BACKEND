-- Hostel portal: the Chief Warden's login and what the School Admin hostel module did not store yet. The records stay
-- the School Admin's own tables. Nothing is removed. The new table is closed to the public keys (RLS on, no policy).

-- ── the warden's role ──
INSERT INTO public.roles (name, display_name, description, is_system_default, scope, data_scope)
VALUES ('HostelWarden', 'Hostel Warden', 'Hostels, rooms, bed allocation, outings, mess and complaints (Hostel portal)', TRUE, 'school', 'campus')
ON CONFLICT (name) DO NOTHING;

-- the modules this role may use, each only when the school's plan has it
INSERT INTO public.role_modules (role_id, module_code)
SELECT r.id, m.code FROM public.roles r CROSS JOIN public.modules m
WHERE r.name = 'HostelWarden'
  AND m.code IN ('student_information', 'hostel', 'cafeteria', 'notifications', 'employee_self_service', 'school_assistant', 'sms_whatsapp', 'whatsapp', 'visitors', 'health_welfare', 'fees', 'parent_app')
ON CONFLICT DO NOTHING;

-- ── hostels: boys or girls, the wardens (HR staff) and facilities ──
ALTER TABLE public.hostels
    ADD COLUMN IF NOT EXISTS gender          VARCHAR(5)   NOT NULL DEFAULT '' CHECK (gender IN ('', 'Boys', 'Girls')),
    ADD COLUMN IF NOT EXISTS warden_id       UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS night_warden_id UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS facilities      VARCHAR(300) NOT NULL DEFAULT '';

-- a hostel whose own name says boys or girls keeps that rule; the others are set by the School Admin
UPDATE public.hostels h SET gender = CASE
        WHEN h.name ~* '\mgirls?\M' THEN 'Girls'
        WHEN h.name ~* '\mboys?\M' THEN 'Boys'
        ELSE '' END
WHERE h.gender = '';

UPDATE public.hostels h SET warden_id = u.id
FROM public.user_profiles u
WHERE h.warden_id IS NULL AND h.warden <> '' AND u.institution_id = h.institution_id
  AND lower(trim(u.first_name || ' ' || u.last_name)) = lower(trim(h.warden))
  AND (SELECT count(*) FROM public.user_profiles x WHERE x.institution_id = h.institution_id AND lower(trim(x.first_name || ' ' || x.last_name)) = lower(trim(h.warden))) = 1;

-- ── room types: beds and air conditioning ──
ALTER TABLE public.hostel_room_types
    ADD COLUMN IF NOT EXISTS beds INTEGER CHECK (beds BETWEEN 1 AND 12),
    ADD COLUMN IF NOT EXISTS ac   BOOLEAN NOT NULL DEFAULT false;
UPDATE public.hostel_room_types t SET beds = (SELECT max(r.beds) FROM public.hostel_rooms r WHERE r.institution_id = t.institution_id AND r.room_type = t.name AND r.beds <= 12)
WHERE t.beds IS NULL;

-- ── beds: cot and locker numbers, from the room and the bed's letter until the school changes them ──
ALTER TABLE public.hostel_beds
    ADD COLUMN IF NOT EXISTS cot_no    VARCHAR(24) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS locker_no VARCHAR(24) NOT NULL DEFAULT '';
UPDATE public.hostel_beds b SET
    cot_no    = left('COT-' || replace(r.code, '-', '') || chr(64 + least(b.seq, 26)), 24),
    locker_no = left('L-' || replace(r.code, '-', '') || b.seq, 24)
FROM public.hostel_rooms r WHERE r.id = b.room_id AND b.cot_no = '';

-- ── outings and home leave: when due back, the parent's consent and the gate pass ──
ALTER TABLE public.hostel_attendance DROP CONSTRAINT IF EXISTS hostel_attendance_status_check;
ALTER TABLE public.hostel_attendance ADD CONSTRAINT hostel_attendance_status_check CHECK (status IN ('Present', 'Approved', 'Out', 'Returned', 'Cancelled'));
ALTER TABLE public.hostel_attendance
    ADD COLUMN IF NOT EXISTS back_on      DATE,
    ADD COLUMN IF NOT EXISTS back_by      VARCHAR(5)  NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS collector    VARCHAR(80) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS consent_by   VARCHAR(80) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS consent_at   TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS request_id   UUID REFERENCES public.parent_requests(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS gate_pass_id UUID REFERENCES public.gate_passes(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS decided_by   UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_hostel_att_request ON public.hostel_attendance (request_id) WHERE request_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_hostel_att_pass ON public.hostel_attendance (gate_pass_id) WHERE gate_pass_id IS NOT NULL;
-- one outing or leave open per student at a time
CREATE UNIQUE INDEX IF NOT EXISTS idx_hostel_att_open ON public.hostel_attendance (student_id) WHERE status IN ('Approved', 'Out') AND gate_pass_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_hostel_att_school ON public.hostel_attendance (institution_id, att_date);

-- ── complaints: category, urgency, reply date and who raised it ──
ALTER TABLE public.hostel_complaints
    ADD COLUMN IF NOT EXISTS category    VARCHAR(20)  NOT NULL DEFAULT 'Other',
    ADD COLUMN IF NOT EXISTS urgent      BOOLEAN      NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS raised_at   TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS due_at      TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS resolution  VARCHAR(200) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS guardian_id UUID REFERENCES public.guardians(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_hostel_complaints_school ON public.hostel_complaints (institution_id, status);
UPDATE public.hostel_complaints SET raised_at = (raised_on + TIME '09:00') AT TIME ZONE 'Asia/Kolkata' WHERE raised_at IS NULL;
ALTER TABLE public.hostel_complaints ALTER COLUMN raised_at SET DEFAULT now();

-- ── residents: diet note, home, a meal plan that starts next month, and how the bed was vacated ──
ALTER TABLE public.hostel_allocations
    ADD COLUMN IF NOT EXISTS diet_note         VARCHAR(80) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS home_town         VARCHAR(60) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS out_of_state      BOOLEAN     NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS next_meal_plan_id UUID REFERENCES public.hostel_meal_plans(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS next_plan_from    DATE,
    ADD COLUMN IF NOT EXISTS left_on           DATE,
    ADD COLUMN IF NOT EXISTS leave_reason      VARCHAR(60) NOT NULL DEFAULT '';

-- a day's menu entry can name several dishes
ALTER TABLE public.hostel_menu
    ALTER COLUMN breakfast TYPE VARCHAR(160), ALTER COLUMN lunch TYPE VARCHAR(160),
    ALTER COLUMN snacks TYPE VARCHAR(160), ALTER COLUMN dinner TYPE VARCHAR(160);

-- ── applications for a bed (from an approved parent app request) ──
CREATE SEQUENCE IF NOT EXISTS public.hostel_application_seq START 231;
CREATE TABLE IF NOT EXISTS public.hostel_applications (
    id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    code           VARCHAR(10) NOT NULL DEFAULT ('HA-' || lpad(nextval('public.hostel_application_seq')::text, 4, '0')),
    student_id     UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    prefers        VARCHAR(40) NOT NULL DEFAULT '',
    diet           VARCHAR(10) NOT NULL DEFAULT '' CHECK (diet IN ('', 'Veg', 'Non-veg', 'Jain')),
    diet_note      VARCHAR(80) NOT NULL DEFAULT '',
    home_town      VARCHAR(60) NOT NULL DEFAULT '',
    guardian_id    UUID REFERENCES public.guardians(id) ON DELETE SET NULL,
    request_id     UUID REFERENCES public.parent_requests(id) ON DELETE SET NULL,
    applied_on     DATE NOT NULL DEFAULT CURRENT_DATE,
    status         VARCHAR(10) NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Allocated', 'Rejected')),
    reply          VARCHAR(200) NOT NULL DEFAULT '',
    decided_by     UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_hostel_app_open ON public.hostel_applications (student_id) WHERE status = 'Pending';
CREATE UNIQUE INDEX IF NOT EXISTS idx_hostel_app_request ON public.hostel_applications (request_id) WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_hostel_app_school ON public.hostel_applications (institution_id, status);
ALTER TABLE public.hostel_applications ENABLE ROW LEVEL SECURITY;

-- ── room change requests ──
CREATE SEQUENCE IF NOT EXISTS public.hostel_room_change_seq START 118;
CREATE TABLE IF NOT EXISTS public.hostel_room_changes (
    id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    code           VARCHAR(10) NOT NULL DEFAULT ('RC-' || lpad(nextval('public.hostel_room_change_seq')::text, 4, '0')),
    student_id     UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    reason         VARCHAR(200) NOT NULL,
    guardian_id    UUID REFERENCES public.guardians(id) ON DELETE SET NULL,
    asked_on       DATE NOT NULL DEFAULT CURRENT_DATE,
    status         VARCHAR(10) NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Moved', 'Rejected')),
    reply          VARCHAR(200) NOT NULL DEFAULT '',
    decided_by     UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_hostel_change_open ON public.hostel_room_changes (student_id) WHERE status = 'Pending';
CREATE INDEX IF NOT EXISTS idx_hostel_change_school ON public.hostel_room_changes (institution_id, status);
ALTER TABLE public.hostel_room_changes ENABLE ROW LEVEL SECURITY;

-- ── meal ratings from residents (sent from the parent app) ──
CREATE TABLE IF NOT EXISTS public.mess_feedback (
    id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    student_id     UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    meal           VARCHAR(10) NOT NULL CHECK (meal IN ('Breakfast', 'Lunch', 'Snacks', 'Dinner')),
    rating         SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
    comment        VARCHAR(200) NOT NULL DEFAULT '',
    meal_date      DATE NOT NULL DEFAULT CURRENT_DATE,
    raised_code    VARCHAR(12) NOT NULL DEFAULT '',
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (student_id, meal, meal_date)
);
CREATE INDEX IF NOT EXISTS idx_mess_feedback_school ON public.mess_feedback (institution_id, meal_date);
ALTER TABLE public.mess_feedback ENABLE ROW LEVEL SECURITY;

-- ── the canteen counter: one charge at a time on a wallet, so the balance and the parent's daily limit always hold ──
CREATE OR REPLACE FUNCTION public.canteen_charge(p_inst UUID, p_student UUID, p_items TEXT, p_amount INTEGER) RETURNS INTEGER
LANGUAGE plpgsql SET search_path = public AS $$
DECLARE w public.canteen_wallets%ROWTYPE; spent INTEGER; day_start TIMESTAMPTZ;
BEGIN
    IF p_amount IS NULL OR p_amount <= 0 THEN RAISE EXCEPTION 'HOSTEL: Nothing to charge.' USING ERRCODE = 'check_violation'; END IF;
    SELECT * INTO w FROM public.canteen_wallets WHERE student_id = p_student AND institution_id = p_inst FOR UPDATE;
    IF NOT FOUND OR w.balance < p_amount THEN RAISE EXCEPTION 'HOSTEL: The wallet has only ₹%.', coalesce(w.balance, 0) USING ERRCODE = 'check_violation'; END IF;
    day_start := date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata';
    SELECT coalesce(sum(amount), 0) INTO spent FROM public.canteen_sales WHERE institution_id = p_inst AND student_id = p_student AND sold_at >= day_start;
    IF spent + p_amount > w.daily_limit THEN RAISE EXCEPTION 'HOSTEL: That goes over the daily limit of ₹%.', w.daily_limit USING ERRCODE = 'check_violation'; END IF;
    UPDATE public.canteen_wallets SET balance = balance - p_amount WHERE student_id = p_student;
    INSERT INTO public.canteen_sales (institution_id, student_id, items, amount) VALUES (p_inst, p_student, left(p_items, 300), p_amount);
    RETURN w.balance - p_amount;
END $$;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON FUNCTION public.canteen_charge(UUID, UUID, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        GRANT EXECUTE ON FUNCTION public.canteen_charge(UUID, UUID, TEXT, INTEGER) TO service_role;
    END IF;
END;
$$;

-- ── monthly mess charges, collected in Fee & Finance with the other dues; one a student a month ──
CREATE TABLE IF NOT EXISTS public.hostel_mess_bills (
    id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    student_id     UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    month          VARCHAR(7) NOT NULL CHECK (month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
    plan_name      VARCHAR(60) NOT NULL DEFAULT '',
    amount         INTEGER NOT NULL CHECK (amount > 0),
    created_by     UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (student_id, month)
);
CREATE INDEX IF NOT EXISTS idx_hostel_mess_bills_school ON public.hostel_mess_bills (institution_id, month);
ALTER TABLE public.hostel_mess_bills ENABLE ROW LEVEL SECURITY;

-- ── bed rules, held by the database whichever screen asks ──
-- A bed is taken only in the same school, in a room that is not blocked, in a hostel for the student's own gender. The
-- room row is locked, so blocking a room and giving out its bed are taken one at a time. (One bed one resident and one
-- resident one bed are the unique indexes of migration 082.)
CREATE OR REPLACE FUNCTION public.hostel_bed_check(p_bed UUID, p_student UUID, p_inst UUID) RETURNS void LANGUAGE plpgsql SET search_path = public AS $$
DECLARE room_id_of UUID; blocked BOOLEAN; room_inst UUID; kind TEXT; sex TEXT; student_inst UUID;
BEGIN
    SELECT b.room_id INTO room_id_of FROM public.hostel_beds b WHERE b.id = p_bed AND b.institution_id = p_inst;
    IF room_id_of IS NULL THEN RAISE EXCEPTION 'HOSTEL: Bed not found.' USING ERRCODE = 'check_violation'; END IF;
    SELECT r.maintenance, r.institution_id, h.gender INTO blocked, room_inst, kind
      FROM public.hostel_rooms r JOIN public.hostels h ON h.id = r.hostel_id WHERE r.id = room_id_of FOR UPDATE OF r;
    IF room_inst IS DISTINCT FROM p_inst THEN RAISE EXCEPTION 'HOSTEL: Bed not found.' USING ERRCODE = 'check_violation'; END IF;
    IF blocked THEN RAISE EXCEPTION 'HOSTEL: That room is blocked for repairs.' USING ERRCODE = 'check_violation'; END IF;
    SELECT s.gender, s.institution_id INTO sex, student_inst FROM public.students s WHERE s.id = p_student;
    IF student_inst IS DISTINCT FROM p_inst THEN RAISE EXCEPTION 'HOSTEL: Student not found.' USING ERRCODE = 'check_violation'; END IF;
    IF kind = '' THEN RAISE EXCEPTION 'HOSTEL: Set whether this hostel is for boys or girls first (School Admin, Hostel Setup).' USING ERRCODE = 'check_violation'; END IF;
    IF (kind = 'Boys' AND lower(coalesce(sex, '')) NOT IN ('male', 'm', 'boy')) OR (kind = 'Girls' AND lower(coalesce(sex, '')) NOT IN ('female', 'f', 'girl')) THEN
        RAISE EXCEPTION 'HOSTEL: This is a % hostel; the student''s record does not match.', lower(kind) USING ERRCODE = 'check_violation';
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public.hostel_alloc_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE new_bed BOOLEAN; new_transfer BOOLEAN;
BEGIN
    IF NEW.status = 'Vacated' THEN RETURN NEW; END IF;
    IF TG_OP = 'INSERT' THEN
        new_bed := true; new_transfer := NEW.transfer_bed_id IS NOT NULL;
    ELSE
        new_bed := NEW.bed_id IS DISTINCT FROM OLD.bed_id OR NEW.student_id IS DISTINCT FROM OLD.student_id OR OLD.status = 'Vacated';
        new_transfer := NEW.transfer_bed_id IS NOT NULL AND NEW.transfer_bed_id IS DISTINCT FROM OLD.transfer_bed_id;
    END IF;
    IF new_bed THEN PERFORM public.hostel_bed_check(NEW.bed_id, NEW.student_id, NEW.institution_id); END IF;
    IF new_transfer THEN PERFORM public.hostel_bed_check(NEW.transfer_bed_id, NEW.student_id, NEW.institution_id); END IF;
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS hostel_alloc_guard ON public.hostel_allocations;
CREATE TRIGGER hostel_alloc_guard BEFORE INSERT OR UPDATE ON public.hostel_allocations FOR EACH ROW EXECUTE FUNCTION public.hostel_alloc_guard();

CREATE OR REPLACE FUNCTION public.hostel_room_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
    IF NEW.maintenance AND NOT OLD.maintenance AND EXISTS (
        SELECT 1 FROM public.hostel_allocations a JOIN public.hostel_beds b ON b.id = a.bed_id WHERE b.room_id = NEW.id AND a.status <> 'Vacated') THEN
        RAISE EXCEPTION 'HOSTEL: Move the students out of this room first.' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS hostel_room_guard ON public.hostel_rooms;
CREATE TRIGGER hostel_room_guard BEFORE UPDATE OF maintenance ON public.hostel_rooms FOR EACH ROW EXECUTE FUNCTION public.hostel_room_guard();

-- the database functions are for the triggers only
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON FUNCTION public.hostel_bed_check(UUID, UUID, UUID) FROM PUBLIC, anon, authenticated;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        GRANT EXECUTE ON FUNCTION public.hostel_bed_check(UUID, UUID, UUID) TO service_role;
    END IF;
END;
$$;

-- ── SMS and WhatsApp to residents' parents; they send once the platform team adds the provider's template id ──
INSERT INTO public.message_templates (name, key, channel, body, is_active)
SELECT t.name, 'hostel_alert', t.channel, '{{school_name}}: {{message}}', TRUE
FROM (VALUES ('Hostel message to parents (SMS)', 'sms'), ('Hostel message to parents (WhatsApp)', 'whatsapp')) AS t(name, channel)
WHERE NOT EXISTS (SELECT 1 FROM public.message_templates m WHERE m.key = 'hostel_alert' AND m.channel = t.channel);
