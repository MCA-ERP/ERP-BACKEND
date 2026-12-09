-- An incident can name the student it concerns, by admission number.
ALTER TABLE public.campus_incidents
    ADD COLUMN IF NOT EXISTS student_id   UUID REFERENCES public.students(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS student_name VARCHAR(150),
    ADD COLUMN IF NOT EXISTS class_name   VARCHAR(30),
    ADD COLUMN IF NOT EXISTS section      VARCHAR(30),
    ADD COLUMN IF NOT EXISTS admission_no VARCHAR(40);
