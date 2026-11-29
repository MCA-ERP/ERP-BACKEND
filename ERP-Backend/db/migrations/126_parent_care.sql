-- Parent portal: where an uploaded homework, assignment or health document is stored, and the parent's own tick on a
-- piece of homework (separate from handing it in). The new table is closed to the public keys (RLS on, no policy).

ALTER TABLE public.hw_submissions ADD COLUMN IF NOT EXISTS file_path VARCHAR(300);
ALTER TABLE public.assignment_submissions ADD COLUMN IF NOT EXISTS file_path VARCHAR(300);
ALTER TABLE public.parent_health_updates ADD COLUMN IF NOT EXISTS attachment_path VARCHAR(300);

CREATE TABLE IF NOT EXISTS public.parent_homework_done (
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    homework_id    UUID NOT NULL REFERENCES public.homework(id) ON DELETE CASCADE,
    student_id     UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    done_on        DATE NOT NULL DEFAULT CURRENT_DATE,
    created_by     UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
    PRIMARY KEY (homework_id, student_id)
);
ALTER TABLE public.parent_homework_done ENABLE ROW LEVEL SECURITY;
