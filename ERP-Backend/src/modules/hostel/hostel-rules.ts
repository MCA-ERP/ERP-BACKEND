import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";

/**
 * The rules of the school's hostels, shared by the School Admin hostel module, the Hostel portal, the Parent portal and
 * the gate. What the database also enforces (migration 133) is checked here first, so people get a clear answer.
 */
export const WARDEN = "HostelWarden";
export const HOSTEL_ROLES = [WARDEN];
export const GENDERS = ["Boys", "Girls"] as const;

export const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
export const nowHm = () => new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" });
export const nice = (d: string) => new Date(`${d.slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
export const addDays = (d: string, n: number) => new Date(Date.parse(`${d.slice(0, 10)}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
export const weekday = (d: string) => new Date(`${d.slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-IN", { weekday: "long", timeZone: "UTC" });

// ═════════════ before migration 133 ═════════════
export const NEEDS_UPDATE = "This needs a database update (migration 133). Ask your platform administrator to apply it.";
export const missing = (e: { code?: string; message: string } | null) => !!e && (["42P01", "42703", "PGRST204", "PGRST205"].includes(e.code ?? "") || /does not exist|schema cache/i.test(e.message));
let applied = false;
/** Whether migration 133 is in the database; once seen it is not asked again. */
export async function ready133(): Promise<boolean> {
  if (applied) return true;
  const r = await supabaseAdmin.from("hostels").select("gender").limit(1);
  if (r.error && !missing(r.error)) throw new HttpError(500, r.error.message);
  applied = !r.error;
  return applied;
}
export async function need133() { if (!(await ready133())) throw new HttpError(503, NEEDS_UPDATE); }
/** For tests. */
export const forget133 = () => { applied = false; };

// ═════════════ the school's hostel rules (school_settings "hostel_rules") ═════════════
const hm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a time like 21:00.");
export const DAYS = ["Sundays", "Saturdays", "Saturdays and Sundays", "Any day"] as const;
export const rulesIn = z.object({
  roll_call: hm,
  outing_days: z.enum(DAYS),
  outing_from: hm,
  outing_to: hm,
  dinner_time: hm,
  breakfast_time: hm,
  lunch_time: hm,
  snacks_time: hm,
  /** When on, each month's mess charge of every resident goes to Fee & Finance. */
  mess_billing: z.boolean(),
}).strict().refine((r) => r.outing_to > r.outing_from, "Outings must end after they start.");
export type HostelRules = z.infer<typeof rulesIn>;
export const DEFAULT_RULES: HostelRules = { roll_call: "21:00", outing_days: "Sundays", outing_from: "10:00", outing_to: "17:00", dinner_time: "19:45", breakfast_time: "07:15", lunch_time: "12:45", snacks_time: "16:45", mess_billing: false };
export async function hostelRules(inst: string): Promise<HostelRules> {
  const r = check(await supabaseAdmin.from("school_settings").select("value").eq("institution_id", inst).eq("key", "hostel_rules").maybeSingle()) as { value: Partial<HostelRules> } | null;
  const parsed = rulesIn.safeParse({ ...DEFAULT_RULES, ...(r?.value ?? {}) });
  return parsed.success ? parsed.data : DEFAULT_RULES;
}
export async function saveHostelRules(inst: string, input: unknown) {
  const value = rulesIn.parse(input);
  check(await supabaseAdmin.from("school_settings").upsert({ institution_id: inst, key: "hostel_rules", value, updated_at: new Date().toISOString() }, { onConflict: "institution_id,key" }).select("key"));
  return value;
}

/** Why an outing (a few hours, not a night away) may not be taken then, or null. Home leave is not limited by these. */
export function outingRefusal(r: HostelRules, o: { from: string; out: string; back_on: string; back: string }): string | null {
  const day = weekday(o.from);
  const allowed = r.outing_days === "Any day" || (r.outing_days === "Saturdays and Sundays" ? day === "Saturday" || day === "Sunday" : r.outing_days === `${day}s`);
  if (!allowed) return `Outings are on ${r.outing_days.toLowerCase()} only. For a night away, use home leave.`;
  if (o.back_on !== o.from) return "An outing ends the same day. For a night away, use home leave.";
  if (o.out < r.outing_from || o.back > r.outing_to) return `Outings are from ${r.outing_from} to ${r.outing_to}.`;
  return null;
}

// ═════════════ who may sleep where ═════════════
export function sexOf(gender: string | null | undefined): "Boys" | "Girls" | "" {
  const g = (gender ?? "").trim().toLowerCase();
  return ["male", "m", "boy"].includes(g) ? "Boys" : ["female", "f", "girl"].includes(g) ? "Girls" : "";
}
/** Why this student may not have a bed in this hostel and room, or null. */
export function bedRefusal(hostelGender: string, studentGender: string | null | undefined, blocked: boolean): string | null {
  if (blocked) return "That room is blocked for repairs.";
  if (!hostelGender) return "Set whether this hostel is for boys or girls first (School Admin, Hostel Setup).";
  if (sexOf(studentGender) !== hostelGender) return `This is a ${hostelGender.toLowerCase()} hostel; the student's record does not match.`;
  return null;
}

// ═════════════ what a parent asks in the parent app ═════════════
export const APPLICATION = "Hostel application";
export const LEAVE_REQUEST = "Hostel leave";
export interface LeaveAsk { kind: "Home leave" | "Outing"; from: string; out: string; back_on: string; back: string; collector: string; note: string }
/** The parent app writes "kind · date time to date time · collector · consent given · note". Null if typed otherwise. */
export function parseLeave(details: string): LeaveAsk | null {
  const m = details.match(/^(Home leave|Outing) · (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) to (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) · (.+?) · consent given(?: · (.*))?$/);
  return m ? { kind: m[1] as LeaveAsk["kind"], from: m[2]!, out: m[3]!, back_on: m[4]!, back: m[5]!, collector: m[6]!, note: m[7] ?? "" } : null;
}
/** "Full boarding · from June · Twin room · Vegetarian · home: Khammam · note" */
export function parseApplication(details: string) {
  const [boarding = "", from = "", room = "", food = "", ...rest] = details.split(" · ");
  const home = rest.find((p) => p.startsWith("home: ")) ?? "";
  return { boarding, from: from.replace(/^from /, ""), room, food, home_town: home.slice(6), note: rest.filter((p) => p !== home).join(" · ") };
}

// ═════════════ complaints ═════════════
export const CATEGORIES = ["Electrical", "Plumbing", "Furniture", "Housekeeping", "Wi-Fi", "Mess food", "Roommate issue", "Other"] as const;
/** Urgent complaints should be fixed within 12 hours, others within 48. */
export const HOURS = { urgent: 12, other: 48 } as const;
export const dueAt = (raised: string | Date, urgent: boolean) => new Date(new Date(raised).getTime() + (urgent ? HOURS.urgent : HOURS.other) * 3600000).toISOString();
export interface Timed { status: string; raised_on: string; raised_at?: string | null; due_at?: string | null; urgent?: boolean }
export const raisedAt = (c: Timed) => c.raised_at || new Date(`${c.raised_on}T09:00:00+05:30`).toISOString();
export const isOverdue = (c: Timed, now: Date = new Date()) => c.status !== "Resolved" && Date.parse(c.due_at || dueAt(raisedAt(c), !!c.urgent)) < now.getTime();
