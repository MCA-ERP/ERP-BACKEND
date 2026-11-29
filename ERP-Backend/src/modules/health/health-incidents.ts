import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";

/** Serious health incidents that are not closed, for the school nurse, counsellor and Principal. */
export async function seriousIncidents(inst: string) {
  const rows = (check(await supabaseAdmin.from("first_aid").select("id, code, student_id, what, incident_date").eq("institution_id", inst).eq("severity", "Serious").neq("status", "Closed").order("incident_date", { ascending: false }).limit(10)) ?? []) as { id: string; code: string; student_id: string; what: string; incident_date: string }[];
  if (!rows.length) return [];
  const people = (check(await supabaseAdmin.from("students").select("id, first_name, last_name").eq("institution_id", inst).in("id", rows.map((r) => r.student_id))) ?? []) as { id: string; first_name: string; last_name: string }[];
  const names = new Map(people.map((s) => [s.id, `${s.first_name} ${s.last_name}`.trim()]));
  return rows.map((r) => ({ id: r.id, code: r.code, student: names.get(r.student_id) ?? "A student", what: r.what, date: r.incident_date }));
}
