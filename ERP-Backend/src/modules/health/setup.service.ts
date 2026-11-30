import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { need132, ready132, today } from "./health-rules";
import { healthRules } from "./health-data";

/**
 * What the School Admin sets for the health desk: sick-room beds and hours and the school doctor (school_settings, keys
 * "health_rules" and "health_doctor"), and the screening camps. The health desk reads them and changes none.
 */
export const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
const hm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a time like 10:00.");
const iso = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-01.");

export interface Doctor { name: string; qualification: string; weekday: number; from: string; to: string; booked: string[] }
export async function doctor(inst: string): Promise<Doctor | null> {
  const r = check(await supabaseAdmin.from("school_settings").select("value").eq("institution_id", inst).eq("key", "health_doctor").maybeSingle()) as { value: Partial<Doctor> } | null;
  const d = r?.value;
  return d?.name ? { name: d.name, qualification: d.qualification ?? "", weekday: d.weekday ?? 3, from: d.from ?? "", to: d.to ?? "", booked: d.booked ?? [] } : null;
}
/** The doctor's next visiting day, today included. */
export function nextVisit(weekday: number, on: string) {
  const at = new Date(`${on}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + ((weekday - at.getUTCDay() + 7) % 7));
  return at.toISOString().slice(0, 10);
}

export async function setup(inst: string) {
  const [rules, d] = await Promise.all([healthRules(inst), doctor(inst)]);
  return { beds: rules.beds, hours: rules.hours, doctor: d ?? { name: "", qualification: "", weekday: 3, from: "10:00", to: "12:00", booked: [] as string[] }, days: [...DAYS] };
}
const SETUP = z.object({
  beds: z.number().int().min(1, "At least one bed.").max(50), hours: z.string().trim().max(60),
  doctor: z.object({ name: z.string().trim().max(80), qualification: z.string().trim().max(60), weekday: z.number().int().min(0).max(6), from: hm.or(z.literal("")), to: hm.or(z.literal("")), booked: z.array(z.string().trim().min(1).max(120)).max(30) }).strict(),
}).strict();
export async function saveSetup(inst: string, input: unknown) {
  const i = SETUP.parse(input); const at = new Date().toISOString();
  check(await supabaseAdmin.from("school_settings").upsert([
    { institution_id: inst, key: "health_rules", value: { beds: i.beds, hours: i.hours }, updated_at: at },
    { institution_id: inst, key: "health_doctor", value: i.doctor, updated_at: at },
  ], { onConflict: "institution_id,key" }).select("key"));
  return { ok: true };
}

// ═════════════ screening camps ═════════════
export interface Camp { id: string; code: string; name: string; camp_date: string; run_by: string; for_classes: string; screened: number | null; referred: number | null }
export async function camps(inst: string): Promise<{ ready: boolean; items: Camp[] }> {
  if (!(await ready132())) return { ready: false, items: [] };
  return { ready: true, items: (check(await supabaseAdmin.from("screening_camps").select("id, code, name, camp_date, run_by, for_classes, screened, referred").eq("institution_id", inst).order("camp_date").limit(500)) ?? []) as Camp[] };
}
const CAMP = z.object({ name: z.string().trim().min(2, "Enter the camp's name.").max(80), camp_date: iso, run_by: z.string().trim().max(80), for_classes: z.string().trim().max(60), screened: z.number().int().min(0).max(100000).nullable(), referred: z.number().int().min(0).max(100000).nullable() }).strict();
function checked(input: unknown) {
  const i = CAMP.parse(input);
  if (i.camp_date > today() && (i.screened !== null || i.referred !== null)) throw new HttpError(400, "A camp that has not happened yet has no counts.");
  if (i.referred !== null && (i.screened === null || i.referred > i.screened)) throw new HttpError(400, "The number referred can't be more than the number screened.");
  return i;
}
export async function addCamp(inst: string, input: unknown) {
  const i = checked(input); await need132();
  const codes = (check(await supabaseAdmin.from("screening_camps").select("code").eq("institution_id", inst).limit(2000)) ?? []) as { code: string }[];
  const code = `SC-${String(Math.max(0, ...codes.map((c) => Number(c.code.split("-")[1]) || 0)) + 1).padStart(2, "0")}`;
  return check(await supabaseAdmin.from("screening_camps").insert({ institution_id: inst, code, ...i }).select("id, code").single());
}
export async function editCamp(inst: string, id: string, input: unknown) {
  const i = checked(input); await need132();
  const r = (check(await supabaseAdmin.from("screening_camps").update(i).eq("id", id).eq("institution_id", inst).select("id")) ?? []) as unknown[];
  if (!r.length) throw new HttpError(404, "Camp not found.");
  return { ok: true };
}
