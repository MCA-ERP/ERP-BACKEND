import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { roster, rosterStudent } from "../school/student-mgmt.service";
import { ready132 } from "./health-rules";

/** Reads of the School Admin health module's records that the portal's pages share. Every one is for one school. */
export const one = <T>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? v[0] ?? null : v ?? null);
export const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

export const enrolled = async (inst: string) => (await roster(inst)).items.filter((x) => x.status === "Enrolled" || x.enrol_status === "Enrolled");
export async function student(inst: string, id: string) {
  const x = await rosterStudent(inst, id);
  if (!x || (x.status !== "Enrolled" && x.enrol_status !== "Enrolled")) throw new HttpError(404, "Student not found.");
  return x;
}

export interface HealthRow {
  student_id: string; blood_group: string; allergies: string; conditions: string; contact1_name: string; contact1_mobile: string; contact2_name: string; contact2_mobile: string; updated_on: string;
  severe_allergy?: boolean; doctor_name?: string; doctor_phone?: string; insurance?: string; care_note?: string;
}
const BASE = "student_id, blood_group, allergies, conditions, contact1_name, contact1_mobile, contact2_name, contact2_mobile, updated_on";
export async function healthRows(inst: string, studentId?: string) {
  const cols = (await ready132()) ? `${BASE}, severe_allergy, doctor_name, doctor_phone, insurance, care_note` : BASE;
  let q = supabaseAdmin.from("student_health").select(cols).eq("institution_id", inst);
  if (studentId) q = q.eq("student_id", studentId);
  const res = await q.limit(10000);
  if (res.error) throw new HttpError(500, res.error.message);
  return (res.data ?? []) as unknown as HealthRow[];
}

export interface Medicine { id: string; student_id: string; medicine: string; dose_when: string; until: string; consent: boolean; status: string; dose?: string; starts?: string | null; consent_by?: string }
export async function medicines(inst: string, filter: { from?: string; student?: string } = {}) {
  const base = "id, student_id, medicine, dose_when, until, consent, status";
  const cols = (await ready132()) ? `${base}, dose, starts, consent_by` : base;
  let q = supabaseAdmin.from("medication_records").select(cols).eq("institution_id", inst);
  if (filter.from) q = q.eq("status", "Active").gte("until", filter.from);
  if (filter.student) q = q.eq("student_id", filter.student);
  const res = await q.order("until", { ascending: false }).limit(3000);
  if (res.error) throw new HttpError(500, res.error.message);
  return (res.data ?? []) as unknown as Medicine[];
}
/** Doses recorded since the given day (India time) for these medicines. */
export async function dosesSince(medicineIds: string[], from: string) {
  if (!medicineIds.length) return [] as { medication_id: string; given_at: string; given_by: string }[];
  return (check(await supabaseAdmin.from("medication_doses").select("medication_id, given_at, given_by").in("medication_id", medicineIds.slice(0, 500)).gte("given_at", `${from}T00:00:00+05:30`).order("given_at", { ascending: false }).limit(3000)) ?? []) as { medication_id: string; given_at: string; given_by: string }[];
}

export interface Request { id: string; code: string; guardian_id: string; student_id: string | null; req_type: string; details: string; raised_on: string; status: string; created_by: string | null; guardians: { full_name: string } | { full_name: string }[] | null }
/** The health requests parents sent from their app. */
export async function parentRequests(inst: string, type: "Medication consent" | "Counselling") {
  return (check(await supabaseAdmin.from("parent_requests").select("id, code, guardian_id, student_id, req_type, details, raised_on, status, created_by, guardians:guardian_id(full_name)").eq("institution_id", inst).eq("kind", "app").eq("req_type", type).order("raised_on", { ascending: false }).order("created_at", { ascending: false }).limit(500)) ?? []) as unknown as Request[];
}

export const SICK_BEDS = 4;
/** The school's health rules (school_settings "health_rules"); a school that has set none gets four sick-room beds. */
export async function healthRules(inst: string) {
  const r = check(await supabaseAdmin.from("school_settings").select("value").eq("institution_id", inst).eq("key", "health_rules").maybeSingle()) as { value: { beds?: number; hours?: string } } | null;
  const beds = Number(r?.value.beds);
  return { beds: Number.isInteger(beds) && beds >= 1 && beds <= 50 ? beds : SICK_BEDS, hours: String(r?.value.hours ?? "") };
}

/** The parent to call for each of these students: the primary contact first. Only this school's guardians. */
export async function parentsOf(inst: string, studentIds: string[]) {
  type G = { full_name: string; phone: string };
  const out = new Map<string, { name: string; mobile: string }>();
  for (let i = 0; i < studentIds.length; i += 200) {
    const rows = (check(await supabaseAdmin.from("student_guardians").select("student_id, is_primary_contact, guardians:guardian_id!inner(institution_id, full_name, phone)").in("student_id", studentIds.slice(i, i + 200)).eq("guardians.institution_id", inst).limit(1000)) ?? []) as unknown as { student_id: string; is_primary_contact: boolean; guardians: G | G[] }[];
    for (const r of rows.sort((a, b) => Number(b.is_primary_contact) - Number(a.is_primary_contact))) {
      const g = one(r.guardians);
      if (g && !out.has(r.student_id)) out.set(r.student_id, { name: g.full_name, mobile: g.phone === "-" ? "" : g.phone });
    }
  }
  return out;
}
