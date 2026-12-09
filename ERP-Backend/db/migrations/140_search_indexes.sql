-- Search boxes use "contains" matching (ILIKE '%text%'), which an ordinary index cannot help with, so every search read the
-- whole table. Trigram indexes make those searches fast. Nothing about the data or any screen changes.
create extension if not exists pg_trgm with schema extensions;

create index if not exists user_profiles_first_name_trgm on user_profiles using gin (first_name extensions.gin_trgm_ops);
create index if not exists user_profiles_last_name_trgm  on user_profiles using gin (last_name extensions.gin_trgm_ops);
create index if not exists user_profiles_email_trgm      on user_profiles using gin (email extensions.gin_trgm_ops);

create index if not exists institutions_name_trgm on institutions using gin (name extensions.gin_trgm_ops);
create index if not exists institutions_code_trgm on institutions using gin (code extensions.gin_trgm_ops);
create index if not exists institutions_city_trgm on institutions using gin (city extensions.gin_trgm_ops);

create index if not exists students_first_name_trgm on students using gin (first_name extensions.gin_trgm_ops);
create index if not exists students_last_name_trgm  on students using gin (last_name extensions.gin_trgm_ops);
create index if not exists students_registration_no_trgm on students using gin (registration_no extensions.gin_trgm_ops);

create index if not exists support_tickets_subject_trgm on support_tickets using gin (subject extensions.gin_trgm_ops);
create index if not exists support_tickets_code_trgm    on support_tickets using gin (code extensions.gin_trgm_ops);

create index if not exists audit_logs_actor_email_trgm on audit_logs using gin (actor_email extensions.gin_trgm_ops);
create index if not exists audit_logs_action_trgm      on audit_logs using gin (action extensions.gin_trgm_ops);

create index if not exists login_events_email_trgm on login_events using gin (email extensions.gin_trgm_ops);
