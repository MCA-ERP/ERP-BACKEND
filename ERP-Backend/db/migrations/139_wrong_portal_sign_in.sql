-- ====================================================================
-- MIGRATION 139: LOGIN HISTORY RECORDS A SIGN-IN AT THE WRONG ADDRESS
-- A platform-team login on erp.<domain>, or a school login on admin.<domain>, is refused
-- and shown in login history as 'wrong_portal'.
-- ====================================================================

ALTER TABLE public.login_events DROP CONSTRAINT IF EXISTS login_events_reason_check;
ALTER TABLE public.login_events
    ADD CONSTRAINT login_events_reason_check
    CHECK (reason IN ('ok', 'bad_password', 'locked', 'suspended', 'school_inactive', 'no_profile', 'unknown_email', 'sign_out', 'code_sent', 'code_failed', 'wrong_portal'));
