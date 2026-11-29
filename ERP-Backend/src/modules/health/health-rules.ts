import { supabaseAdmin } from "../../../db/client";
import { HttpError } from "../../lib/http-error";

/**
 * The rules of the school's health and counselling records, shared by the Health & Counselling portal, the School Admin
 * health module, the Teacher, Parent and Principal portals. Who may see what is decided here and checked on the server.
 */
export const NURSE = "SchoolNurse";
export const COUNSELLOR = "Counsellor";
export const HEALTH_ROLES = [NURSE, COUNSELLOR];
/** School leaders who may open health records and health requests in the School Admin portal. */
export const HEALTH_LEADERS = ["InstitutionAdmin", "Principal", "VicePrincipal", "SuperAdmin"];

export const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
export const nowHm = () => new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" });
export const nice = (d: string) => new Date(`${d.slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

// ═════════════ before migration 132 ═════════════
export const NEEDS_UPDATE = "This needs a database update (migration 132). Ask your platform administrator to apply it.";
const missing = (e: { code?: string; message: string } | null) => !!e && (["42P01", "42703", "PGRST204", "PGRST205"].includes(e.code ?? "") || /does not exist|schema cache/i.test(e.message));
let applied = false;
/** Whether migration 132 is in the database; once seen it is not asked again. */
export async function ready132(): Promise<boolean> {
  if (applied) return true;
  const r = await supabaseAdmin.from("student_health").select("doctor_name").limit(1);
  if (r.error && !missing(r.error)) throw new HttpError(500, r.error.message);
  applied = !r.error;
  return applied;
}
export async function need132() { if (!(await ready132())) throw new HttpError(503, NEEDS_UPDATE); }
/** For tests. */
export const forget132 = () => { applied = false; };

// ═════════════ alerts: all a teacher is told ═════════════
const NONE = /^(none|nil|no|na|n\/a|-|—)$/i;
export const said = (s: string | null | undefined) => (!s || NONE.test(s.trim()) ? "" : s.trim());
export interface AlertSource { allergies?: string | null; conditions?: string | null; severe_allergy?: boolean | null; care_note?: string | null }
export const SEVERE_CARE = "Call the school nurse at once · call 108 if breathing is affected";
export const PLAIN_CARE = "Tell the nurse";
/** "Severe allergy: peanuts · Asthma" and what to do; null when there is nothing to watch for. */
export function alertOf(h: AlertSource | null | undefined): { alert: string; what_to_do: string; severe: boolean } | null {
  if (!h) return null;
  const allergy = said(h.allergies); const condition = said(h.conditions);
  if (!allergy && !condition) return null;
  const severe = !!allergy && !!h.severe_allergy;
  return { alert: [allergy && `${severe ? "Severe allergy" : "Allergy"}: ${allergy}`, condition].filter(Boolean).join(" · "), what_to_do: h.care_note?.trim() || (severe ? SEVERE_CARE : PLAIN_CARE), severe };
}

/** The alert of each of these students of this school. Only allergies, conditions and what to do are read. */
export async function alertsFor(inst: string, studentIds: string[]) {
  type Row = AlertSource & { student_id: string; updated_on: string | null };
  const out = new Map<string, NonNullable<ReturnType<typeof alertOf>> & { updated_on: string | null }>();
  if (!studentIds.length) return out;
  const cols = (await ready132()) ? "student_id, allergies, conditions, updated_on, severe_allergy, care_note" : "student_id, allergies, conditions, updated_on";
  const res = await supabaseAdmin.from("student_health").select(cols).eq("institution_id", inst).in("student_id", studentIds);
  if (res.error) throw new HttpError(500, res.error.message);
  for (const row of (res.data ?? []) as unknown as Row[]) { const a = alertOf(row); if (a) out.set(row.student_id, { ...a, updated_on: row.updated_on }); }
  return out;
}

// ═════════════ medicines ═════════════
export interface MedicineState { consent: boolean; status: string; until: string; starts?: string | null; dose_when: string }
const asNeeded = (when: string) => /as needed|if |when required|sos|prn/i.test(when);
/** Why a dose may not be recorded now, or null. A dose without a signed consent is always refused. */
export function doseRefusal(m: MedicineState, doses: { given_at: string }[], now: Date = new Date()): string | null {
  const day = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  const on = day(now);
  if (!m.consent) return "The parent's consent is not signed.";
  if (m.status !== "Active" || m.until < on) return "That medication is not active.";
  if (m.starts && m.starts > on) return `This medicine starts on ${nice(m.starts)}.`;
  if (doses.some((d) => now.getTime() - Date.parse(d.given_at) < 30 * 60_000)) return "A dose was recorded in the last 30 minutes.";
  if (!asNeeded(m.dose_when) && doses.some((d) => day(new Date(d.given_at)) === on)) return "Today's dose is already recorded.";
  return null;
}

export interface ParentConsent { medicine: string; dose: string; from: string; to: string }
/** What a parent app consent says: "medicine · dose · 2026-11-03 to 2026-11-16 · consent given". Null if typed otherwise. */
export function parseConsent(details: string): ParentConsent | null {
  const parts = details.split(" · ").map((p) => p.trim());
  const at = parts.findIndex((p) => /^\d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}$/.test(p));
  if (at < 2 || parts[at + 1] !== "consent given") return null;
  const [from, to] = parts[at]!.split(" to ") as [string, string];
  const dose = parts[at - 1]!; const medicine = parts.slice(0, at - 1).join(" · ");
  return medicine && dose && from <= to ? { medicine: medicine.slice(0, 80), dose: dose.slice(0, 80), from, to } : null;
}

// ═════════════ parent requests about health ═════════════
export const HEALTH_REQUESTS = ["Medication consent", "Counselling"];
export const isHealthRequest = (type: string | null | undefined) => HEALTH_REQUESTS.includes(type ?? "");
export const HIDDEN = "Private: handled by the school nurse and counsellor.";
/** A health request as other desks see it: that it exists, never what it says. */
export const forDesk = <T extends { req_type: string | null; details: string; reason?: string | null }>(r: T, role: string): T & { private: boolean } =>
  isHealthRequest(r.req_type) && !HEALTH_LEADERS.includes(role) ? { ...r, details: HIDDEN, reason: null, private: true } : { ...r, private: false };

/** A counselling request without the parent's own words: the parent app writes "topic · who · day, time · note". */
export const withoutNote = (details: string) => details.split(" · ").slice(0, 3).join(" · ") || "Counselling request";
