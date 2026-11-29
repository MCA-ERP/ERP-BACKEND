-- Health & Counselling portal: what the School Admin health module did not store yet. The records stay the School Admin's
-- own tables. New tables are closed to the public keys (RLS on, no policy): only the backend reads and writes them.

-- family doctor, insurance, how serious an allergy is, and what staff should do
ALTER TABLE public.student_health
    ADD COLUMN IF NOT EXISTS severe_allergy BOOLEAN      NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS doctor_name    VARCHAR(80)  NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS doctor_phone   VARCHAR(20)  NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS insurance      VARCHAR(120) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS care_note      VARCHAR(200) NOT NULL DEFAULT '';

-- the dose, the first day, who recorded the parent's signature, and the parent app request it came from
ALTER TABLE public.medication_records
    ADD COLUMN IF NOT EXISTS dose       VARCHAR(80) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS starts     DATE,
    ADD COLUMN IF NOT EXISTS consent_by VARCHAR(80) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS consent_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS request_id UUID REFERENCES public.parent_requests(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_medication_request ON public.medication_records (request_id) WHERE request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_medication_school ON public.medication_records (institution_id, status, until);

-- the sick-room bed a student rests in; one student a bed
ALTER TABLE public.medical_visits ADD COLUMN IF NOT EXISTS bed SMALLINT CHECK (bed BETWEEN 1 AND 50);
CREATE UNIQUE INDEX IF NOT EXISTS idx_medical_visits_bed ON public.medical_visits (institution_id, bed) WHERE status = 'In clinic' AND bed IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_medical_visits_school ON public.medical_visits (institution_id, visit_date);

-- sick-room check-in: vital signs, a note for the family, and when the student left
ALTER TABLE public.medical_visits
    ADD COLUMN IF NOT EXISTS temperature NUMERIC(4,1) CHECK (temperature BETWEEN 90 AND 110),
    ADD COLUMN IF NOT EXISTS pulse       SMALLINT     CHECK (pulse BETWEEN 30 AND 240),
    ADD COLUMN IF NOT EXISTS spo2        SMALLINT     CHECK (spo2 BETWEEN 50 AND 100),
    ADD COLUMN IF NOT EXISTS notes       VARCHAR(200) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS out_time    VARCHAR(5);

-- incident reports: the time, the first aid given and who saw it
ALTER TABLE public.first_aid
    ADD COLUMN IF NOT EXISTS incident_time   VARCHAR(5)   NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS first_aid_given VARCHAR(200) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS witnesses       VARCHAR(160) NOT NULL DEFAULT '';

-- counselling: the topic (the counsellor reads it), the case a student's sessions belong to, progress and the next date
ALTER TABLE public.counselling_sessions
    ADD COLUMN IF NOT EXISTS about     VARCHAR(60) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS case_code VARCHAR(10) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS progress  VARCHAR(12) NOT NULL DEFAULT '' CHECK (progress IN ('', 'Improving', 'Steady', 'Watch')),
    ADD COLUMN IF NOT EXISTS next_on   DATE;

-- referrals to specialists: why, whether that is confidential, and the latest news
ALTER TABLE public.welfare_cases
    ADD COLUMN IF NOT EXISTS why           VARCHAR(200) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS confidential  BOOLEAN      NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS latest_update VARCHAR(200) NOT NULL DEFAULT '';

-- screening camps: entered by the School Admin, read by the health desk
CREATE TABLE IF NOT EXISTS public.screening_camps (
    id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    code           VARCHAR(10) NOT NULL,
    name           VARCHAR(80) NOT NULL,
    camp_date      DATE NOT NULL,
    run_by         VARCHAR(80) NOT NULL DEFAULT '',
    for_classes    VARCHAR(60) NOT NULL DEFAULT '',
    screened       INTEGER CHECK (screened >= 0),
    referred       INTEGER CHECK (referred >= 0),
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (institution_id, code)
);
ALTER TABLE public.screening_camps ENABLE ROW LEVEL SECURITY;

-- counselling notes: read by the school counsellor; the school nurse sees only a note the counsellor shares
CREATE TABLE IF NOT EXISTS public.counselling_notes (
    id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    session_id     UUID NOT NULL REFERENCES public.counselling_sessions(id) ON DELETE CASCADE,
    body           VARCHAR(4000) NOT NULL,
    shared         BOOLEAN NOT NULL DEFAULT false,
    created_by     UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_counselling_notes_session ON public.counselling_notes (institution_id, session_id);
ALTER TABLE public.counselling_notes ENABLE ROW LEVEL SECURITY;

-- no medicine is ever recorded as given without a signed consent, whichever screen or code asks; two people ticking the
-- same dose at once are taken one at a time
CREATE OR REPLACE FUNCTION public.medication_dose_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
DECLARE m public.medication_records%ROWTYPE;
BEGIN
    SELECT * INTO m FROM public.medication_records WHERE id = NEW.medication_id FOR UPDATE;
    IF NOT FOUND OR NOT m.consent THEN
        RAISE EXCEPTION 'No signed consent for this medicine' USING ERRCODE = 'check_violation';
    END IF;
    IF m.status <> 'Active' OR m.until < (NEW.given_at AT TIME ZONE 'Asia/Kolkata')::date
       OR (m.starts IS NOT NULL AND m.starts > (NEW.given_at AT TIME ZONE 'Asia/Kolkata')::date) THEN
        RAISE EXCEPTION 'This medicine is not active today' USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM public.medication_doses d WHERE d.medication_id = NEW.medication_id AND d.given_at > NEW.given_at - INTERVAL '30 minutes') THEN
        RAISE EXCEPTION 'A dose was just recorded' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS medication_dose_guard ON public.medication_doses;
CREATE TRIGGER medication_dose_guard BEFORE INSERT ON public.medication_doses FOR EACH ROW EXECUTE FUNCTION public.medication_dose_guard();

-- SMS and WhatsApp for health alerts to parents. They send only once the platform team adds the provider's template id
-- and the provider keys are set. The text carries no diagnosis or medicine.
INSERT INTO public.message_templates (name, key, channel, body, is_active)
SELECT t.name, 'health_alert', t.channel, '{{school_name}}: {{message}}', TRUE
FROM (VALUES ('Health alert to parents (SMS)', 'sms'), ('Health alert to parents (WhatsApp)', 'whatsapp')) AS t(name, channel)
WHERE NOT EXISTS (SELECT 1 FROM public.message_templates m WHERE m.key = 'health_alert' AND m.channel = t.channel);

-- the School Nurse and Counsellor roles are limited to a list of modules: add own payslips and claims, and texting,
-- which show when the school's plan includes them
INSERT INTO public.role_modules (role_id, module_code)
SELECT r.id, m.code FROM public.roles r
CROSS JOIN public.modules m
WHERE r.name IN ('SchoolNurse', 'Counsellor') AND m.code IN ('health_welfare', 'employee_self_service', 'sms_whatsapp', 'whatsapp')
  AND EXISTS (SELECT 1 FROM public.role_modules rm WHERE rm.role_id = r.id)
ON CONFLICT DO NOTHING;
