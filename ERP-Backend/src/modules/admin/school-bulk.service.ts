import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { enrollStudent } from "../sis/sis.service";
import { bulkImport } from "../school/hr2.service";

/** The platform team's side of bulk uploads: students and staff added to a school they pick. */

/** The classes and sections the students of a school can be placed in this year. */
export async function classSetup(inst: string) {
  const school = check(await supabaseAdmin.from("institutions").select("id").eq("id", inst).is("deleted_at", null).maybeSingle());
  if (!school) throw new HttpError(404, "School not found.");
  const year = check(await supabaseAdmin.from("academic_years").select("id").eq("institution_id", inst).eq("is_current", true).maybeSingle()) as { id: string } | null;
  const [grades, sections] = await Promise.all([
    supabaseAdmin.from("grades").select("id, name, sort_order").eq("institution_id", inst).eq("is_active", true).order("sort_order"),
    year ? supabaseAdmin.from("sections").select("grade_id, name").eq("institution_id", inst).eq("academic_year_id", year.id) : Promise.resolve({ data: [], error: null }),
  ]);
  return { grades: check(grades) as { id: string; name: string }[], sections: check(sections) as { grade_id: string; name: string }[], has_year: !!year };
}

const studentRow = z.object({
  first_name: z.string().trim().min(1).max(100),
  last_name: z.string().trim().min(1).max(100),
  grade: z.string().trim().min(1).max(50),
  section: z.string().trim().max(50).optional(),
  date_of_birth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  guardian_name: z.string().trim().min(1).max(150),
  guardian_phone: z.string().trim().min(5).max(30),
  guardian_relation: z.string().trim().max(50).optional(),
}).strict();

/** Enrols the rows one after another (so roll numbers run in order) and says how each one went. */
export async function addStudents(inst: string, input: unknown, actorProfileId?: string) {
  const { rows } = z.object({ rows: z.array(studentRow).min(1).max(100) }).strict().parse(input);
  const out: { row: number; ok: boolean; error?: string }[] = [];
  for (const [i, r] of rows.entries()) {
    try { await enrollStudent(inst, r, actorProfileId); out.push({ row: i, ok: true }); }
    catch (e) { out.push({ row: i, ok: false, error: e instanceof Error ? e.message : "Could not add this student." }); }
  }
  return { added: out.filter((x) => x.ok).length, rows: out };
}

/** Staff for a school: `dry` only checks the rows. */
export async function addStaff(inst: string, input: unknown) {
  const school = check(await supabaseAdmin.from("institutions").select("id").eq("id", inst).is("deleted_at", null).maybeSingle());
  if (!school) throw new HttpError(404, "School not found.");
  return bulkImport(inst, input, "SuperAdmin");
}
