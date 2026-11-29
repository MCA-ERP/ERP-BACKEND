-- ====================================================================
-- MIGRATION 127: VISITOR & SECURITY PORTAL
-- What the gate records on top of the School Admin's visitor module: visitor contact, badge and photo; who collects a
-- student and how that was checked; material passes; parent pickup codes; the watch list; late arrivals; alerts.
-- Existing rows keep their meaning. Nothing is removed.
-- ====================================================================

-- visitors: the same table as School Admin > Visitors
ALTER TABLE public.visitors
    ADD COLUMN IF NOT EXISTS mobile     VARCHAR(20) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS company    VARCHAR(80) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS vehicle_no VARCHAR(20) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS party      INTEGER NOT NULL DEFAULT 1 CHECK (party BETWEEN 1 AND 50),
    ADD COLUMN IF NOT EXISTS host_id    UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS badge_no   INTEGER CHECK (badge_no BETWEEN 1 AND 20),
    ADD COLUMN IF NOT EXISTS pass_code  VARCHAR(6) DEFAULT lpad((floor(random() * 900000) + 100000)::int::text, 6, '0'),
    ADD COLUMN IF NOT EXISTS photo_path VARCHAR(300),
    ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL;
-- one badge is on one visitor at a time
CREATE UNIQUE INDEX IF NOT EXISTS uq_visitors_badge_in_use ON public.visitors (institution_id, badge_no) WHERE status = 'Checked in' AND badge_no IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_visitors_school_day ON public.visitors (institution_id, visit_date DESC);

-- gate passes: students, staff and now material
ALTER TABLE public.gate_passes DROP CONSTRAINT IF EXISTS gate_passes_for_kind_check;
ALTER TABLE public.gate_passes ADD CONSTRAINT gate_passes_for_kind_check CHECK (for_kind IN ('Student', 'Staff', 'Material'));
ALTER TABLE public.gate_passes DROP CONSTRAINT IF EXISTS gate_passes_status_check;
ALTER TABLE public.gate_passes ADD CONSTRAINT gate_passes_status_check CHECK (status IN ('Pending approval', 'Expected', 'Left', 'Returned', 'Rejected', 'Cancelled'));
ALTER TABLE public.gate_passes
    ADD COLUMN IF NOT EXISTS guardian_id        UUID REFERENCES public.guardians(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS collector_name     VARCHAR(80) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS collector_relation VARCHAR(40) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS collector_mobile   VARCHAR(20) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS pickup_via         VARCHAR(10) NOT NULL DEFAULT '' CHECK (pickup_via IN ('', 'Authorised', 'OTP')),
    ADD COLUMN IF NOT EXISTS otp_to             VARCHAR(20) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS details            VARCHAR(200) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS requested_at       VARCHAR(5),
    ADD COLUMN IF NOT EXISTS return_by          VARCHAR(5),
    ADD COLUMN IF NOT EXISTS returned_at        VARCHAR(5),
    ADD COLUMN IF NOT EXISTS items              VARCHAR(300) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS quantity           INTEGER NOT NULL DEFAULT 1 CHECK (quantity BETWEEN 1 AND 100000),
    ADD COLUMN IF NOT EXISTS going_to           VARCHAR(80) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS vehicle_no         VARCHAR(20) NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS back_on            DATE,
    ADD COLUMN IF NOT EXISTS returned_on        DATE,
    ADD COLUMN IF NOT EXISTS returnable         BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS request_id         UUID REFERENCES public.parent_requests(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS created_by         UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS decided_by         UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS decided_at         TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_gate_passes_school_day ON public.gate_passes (institution_id, pass_date DESC);

-- the one-time code a parent receives when someone not on the pickup list collects their child
CREATE TABLE IF NOT EXISTS public.gate_otps (
    id                 UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    institution_id     UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    student_id         UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    guardian_id        UUID NOT NULL REFERENCES public.guardians(id) ON DELETE CASCADE,
    collector_name     VARCHAR(80) NOT NULL,
    collector_relation VARCHAR(40) NOT NULL,
    collector_mobile   VARCHAR(20) NOT NULL,
    code_hash          VARCHAR(64) NOT NULL,
    expires_at         TIMESTAMPTZ NOT NULL,
    attempts           INTEGER NOT NULL DEFAULT 0,
    used_at            TIMESTAMPTZ,
    channel            VARCHAR(10) NOT NULL DEFAULT '',
    delivered          BOOLEAN NOT NULL DEFAULT FALSE,
    created_by         UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_gate_otps_school ON public.gate_otps (institution_id, student_id, created_at DESC);
ALTER TABLE public.gate_otps ENABLE ROW LEVEL SECURITY;

-- people who must not be let in or collect a student; the Principal approves each entry
CREATE TABLE IF NOT EXISTS public.gate_watchlist (
    id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    name           VARCHAR(80) NOT NULL,
    mobile         VARCHAR(20) NOT NULL DEFAULT '',
    reason         VARCHAR(200) NOT NULL,
    status         VARCHAR(18) NOT NULL DEFAULT 'Pending approval' CHECK (status IN ('Pending approval', 'Watch list', 'Rejected')),
    added_on       DATE NOT NULL DEFAULT CURRENT_DATE,
    added_by       UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    decided_by     UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    decided_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_gate_watchlist_school ON public.gate_watchlist (institution_id, status);
ALTER TABLE public.gate_watchlist ENABLE ROW LEVEL SECURITY;

-- students who came in after the bell; the day's attendance is marked Late with it
CREATE TABLE IF NOT EXISTS public.gate_late_arrivals (
    id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    student_id     UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    late_date      DATE NOT NULL DEFAULT CURRENT_DATE,
    arrived_at     VARCHAR(5) NOT NULL,
    late_min       INTEGER NOT NULL CHECK (late_min > 0),
    reason         VARCHAR(160) NOT NULL,
    parent_state   VARCHAR(16) NOT NULL DEFAULT 'Not sent' CHECK (parent_state IN ('Sent', 'Not sent', 'No parent')),
    sms            BOOLEAN NOT NULL DEFAULT FALSE,
    recorded_by    UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (institution_id, student_id, late_date)
);
CREATE INDEX IF NOT EXISTS idx_gate_late_school ON public.gate_late_arrivals (institution_id, late_date DESC);
ALTER TABLE public.gate_late_arrivals ENABLE ROW LEVEL SECURITY;

-- emergency alerts and drills raised at the gate, until the all clear
CREATE TABLE IF NOT EXISTS public.gate_alerts (
    id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    atype          VARCHAR(30) NOT NULL,
    area           VARCHAR(60) NOT NULL,
    message        VARCHAR(200) NOT NULL,
    drill          BOOLEAN NOT NULL DEFAULT FALSE,
    tell           VARCHAR(60) NOT NULL,
    incident_id    UUID REFERENCES public.campus_incidents(id) ON DELETE SET NULL,
    raised_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    raised_by      UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    cleared_at     TIMESTAMPTZ,
    cleared_by     UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    note           VARCHAR(200) NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_gate_alerts_school ON public.gate_alerts (institution_id, raised_at DESC);
ALTER TABLE public.gate_alerts ENABLE ROW LEVEL SECURITY;

-- SMS template for the pickup code; it sends once the platform team adds the provider's template id
INSERT INTO public.message_templates (name, key, channel, body, is_active)
SELECT 'Student pickup code (SMS)', 'gate_pickup_otp', 'sms', '{{school_name}}: code {{otp}} lets {{collector}} collect {{student}}. Share it only if you agree.', TRUE
WHERE NOT EXISTS (SELECT 1 FROM public.message_templates m WHERE m.key = 'gate_pickup_otp' AND m.channel = 'sms');

-- SMS templates for late arrivals and alerts; they send once the platform team adds the provider's template ids
INSERT INTO public.message_templates (name, key, channel, body, is_active)
SELECT t.name, t.key, 'sms', t.body, TRUE
FROM (VALUES ('Late arrival (SMS)', 'gate_late_arrival', '{{school_name}}: {{student}} came to school at {{time}}, after the bell.'),
             ('Emergency alert (SMS)', 'gate_alert', '{{school_name}}: {{message}}')) AS t(name, key, body)
WHERE NOT EXISTS (SELECT 1 FROM public.message_templates m WHERE m.key = t.key AND m.channel = 'sms');

-- Role module lists (roles without a list need nothing): the security desk gets self-service and the assistant; the
-- Principal needs Visitors to decide watch-list entries.
INSERT INTO public.role_modules (role_id, module_code)
SELECT r.id, m.code FROM public.roles r
CROSS JOIN public.modules m
WHERE ((r.name = 'FrontOfficeSecurity' AND m.code IN ('employee_self_service', 'school_assistant'))
    OR (r.name = 'Principal' AND m.code = 'visitors'))
  AND EXISTS (SELECT 1 FROM public.role_modules rm WHERE rm.role_id = r.id)
ON CONFLICT DO NOTHING;
