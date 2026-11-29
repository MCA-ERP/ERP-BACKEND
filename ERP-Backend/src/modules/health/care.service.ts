import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import * as cam from "../school/campus.service";
import * as h2 from "../school/health2.service";
import { whoAmI } from "../teacher/teacher.service";
import { alertOf, ready132, said, today } from "./health-rules";
import { SUBJECT, tellFamily, type Sender } from "./health-notify";
import { enrolled, healthRows, healthRules, medicines, student } from "./health-data";
import { DAYS, camps, doctor, nextVisit } from "./setup.service";

/** The infirmary, the visit log, screening and incidents. The records are the School Admin health module's own. */
const uid = z.string().uuid("Invalid id.");

// ═════════════ the sick room ═════════════
interface Open { id: string; student_id: string; complaint: string; treatment: string; in_time: string | null; visit_date: string; bed?: number | null; temperature?: number | null; pulse?: number | null; spo2?: number | null; notes?: string }
export async function sickRoom(inst: string) {
  const full = await ready132();
  const [open, people, rows, rules] = await Promise.all([
    supabaseAdmin.from("medical_visits").select(`id, student_id, complaint, treatment, in_time, visit_date${full ? ", bed, temperature, pulse, spo2, notes" : ""}`).eq("institution_id", inst).eq("status", "In clinic").order("visit_date").order("in_time").limit(100),
    enrolled(inst), healthRows(inst), healthRules(inst),
  ]);
  const K = new Map(people.map((p) => [p.id, p])); const H = new Map(rows.map((r) => [r.student_id, r]));
  const resting = ((check(open) ?? []) as unknown as Open[]).map((v) => {
    const p = K.get(v.student_id); const h = H.get(v.student_id); const allergy = said(h?.allergies);
    return { id: v.id, student_id: v.student_id, student: p?.name ?? "", class_label: p?.class_label ?? "", complaint: v.complaint, treatment: v.treatment, in_time: v.in_time ?? "", visit_date: v.visit_date, bed: v.bed ?? null, temperature: v.temperature == null ? null : Number(v.temperature), pulse: v.pulse ?? null, spo2: v.spo2 ?? null, notes: v.notes ?? "", allergy: allergy ? `${h?.severe_allergy ? "Severe allergy" : "Allergy"}: ${allergy}` : "" };
  }).sort((a, b) => (a.bed ?? 99) - (b.bed ?? 99));
  const taken = new Set(resting.map((r) => r.bed));
  return { beds: rules.beds, free: full ? Array.from({ length: rules.beds }, (_, i) => i + 1).filter((n) => !taken.has(n)) : [], resting };
}
/** The check-in form: free beds, and for each student what to watch for and which medicines have a signed consent. */
export async function checkInOptions(inst: string) {
  const on = today();
  const [room, people, rows, meds, full] = await Promise.all([sickRoom(inst), enrolled(inst), healthRows(inst), medicines(inst, { from: on }), ready132()]);
  const H = new Map(rows.map((r) => [r.student_id, r]));
  return {
    date: on, complaints: cam.COMPLAINTS, free: room.free, can_record_vitals: full,
    students: people.map((p) => ({
      id: p.id, name: `${p.name} · ${p.class_label}`, alert: alertOf(H.get(p.id))?.alert ?? "",
      consented: meds.filter((m) => m.student_id === p.id && m.consent && (!m.starts || m.starts <= on)).map((m) => m.medicine),
    })),
  };
}
export async function checkIn(inst: string, me: string, input: unknown, from: Sender) {
  const i = z.object({ student_id: uid, complaint: z.string().min(1), treatment: z.string().trim().min(2, "Say what was done.").max(120), bed: z.number().int().min(1).max(50).nullable().optional(), temperature: z.number().optional(), pulse: z.number().optional(), spo2: z.number().optional(), notes: z.string().optional() }).strict().parse(input);
  if (i.bed && i.bed > (await healthRules(inst)).beds) throw new HttpError(400, "That bed is not in the sick room.");
  return cam.addVisit(inst, { ...i, status: "In clinic", visit_date: today(), seen_by: (await whoAmI(inst, me)).name }, from);
}
export const discharge = (inst: string, id: string, input: unknown, from: Sender) => cam.setVisit(inst, uid.parse(id), input, from);
/** Every sick-room visit, newest first. */
export async function register(inst: string) {
  const v = await cam.medicalVisits(inst);
  return { date: today(), items: v.items.map((x) => ({ id: x.id, visit_date: x.visit_date, in_time: x.in_time ?? "", out_time: x.out_time ?? "", student: x.student, class_label: x.class_label, registration_no: x.registration_no, complaint: x.complaint, treatment: x.treatment, status: x.status, seen_by: x.seen_by })) };
}

// ═════════════ the visit log: two weeks and the school doctor ═════════════
/** The last `span` days, Sundays left out, with how many visits each had. */
export function byDay(dates: string[], on: string, span = 14) {
  const out: { date: string; count: number }[] = [];
  for (let back = span - 1; back >= 0; back--) {
    const d = new Date(`${on}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - back);
    const date = d.toISOString().slice(0, 10); const count = dates.filter((x) => x === date).length;
    // a Sunday is shown only if someone did come
    if (d.getUTCDay() !== 0 || count) out.push({ date, count });
  }
  return out;
}
export async function visitLog(inst: string) {
  const on = today();
  const since = new Date(Date.parse(`${on}T00:00:00Z`) - 13 * 86400000).toISOString().slice(0, 10);
  const [rows, doc] = await Promise.all([supabaseAdmin.from("medical_visits").select("visit_date, complaint").eq("institution_id", inst).gte("visit_date", since).lte("visit_date", on).limit(5000), doctor(inst)]);
  const V = (check(rows) ?? []) as { visit_date: string; complaint: string }[];
  const reasons = new Map<string, number>();
  for (const v of V) reasons.set(v.complaint, (reasons.get(v.complaint) ?? 0) + 1);
  return {
    date: on,
    days: byDay(V.map((v) => v.visit_date), on),
    reasons: [...reasons.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count).slice(0, 10),
    doctor: doc ? { name: doc.name, qualification: doc.qualification, day: DAYS[doc.weekday] ?? "", from: doc.from, to: doc.to, next: nextVisit(doc.weekday, on), booked: doc.booked } : null,
  };
}

// ═════════════ screening ═════════════
/** A rough flag for school-age children, not an age and sex percentile: the school doctor decides. */
export const bmiBand = (bmi: number | null) => (bmi === null ? "" : bmi < 13.5 ? "Low" : bmi > 23 ? "High" : "Normal");
/** 6/12 or worse is sent to an eye doctor; 6/6 and 6/9 are not. */
export const weakVision = (vision: string) => { const m = /\b6\s*\/\s*(\d{1,2})\b/.exec(vision); return !!m && Number(m[1]) >= 12; };
export const DENTAL = ["Normal", "Needs attention", "Refer to dentist"] as const;
export async function screening(inst: string) {
  const [s, list] = await Promise.all([h2.screenings(inst), camps(inst)]);
  const people = new Map((await enrolled(inst)).map((p) => [p.id, p]));
  // one line a student: the newest of each measurement
  const latest = new Map<string, { id: string; student: string; class_label: string; registration_no: string; height_cm: number | null; weight_kg: number | null; bmi: number | null; band: string; vision: string; status: string; screened_on: string }>();
  for (const x of s.items) {
    const p = people.get(x.student_id); if (!p) continue;
    const row = latest.get(x.student_id);
    if (!row) latest.set(x.student_id, { id: x.student_id, student: p.name, class_label: p.class_label, registration_no: p.registration_no, height_cm: x.height_cm, weight_kg: x.weight_kg === null ? null : Number(x.weight_kg), bmi: x.bmi, band: bmiBand(x.bmi), vision: x.vision, status: x.status, screened_on: x.screened_on });
    else { row.height_cm ??= x.height_cm; row.weight_kg ??= x.weight_kg === null ? null : Number(x.weight_kg); if (row.bmi === null) { row.bmi = x.bmi; row.band = bmiBand(x.bmi); } row.vision ||= x.vision; }
  }
  return { students: s.students, dental: [...DENTAL], camps: list.items, latest: [...latest.values()].map((r) => ({ ...r, vision: r.vision && weakVision(r.vision) ? `${r.vision} · referred` : r.vision })) };
}
/** Saves a measurement. A weak eye test or a dental referral opens a referral and tells the parents. */
export async function measure(inst: string, me: string, input: unknown, from: Sender) {
  const i = z.object({ student_id: uid, height_cm: z.number().int().nullable(), weight_kg: z.number().nullable(), vision: z.string().trim().max(60), dental: z.enum(DENTAL) }).strict().parse(input);
  const eyes = weakVision(i.vision); const teeth = i.dental === "Refer to dentist";
  const status = eyes || teeth ? "Referred" : i.dental === "Needs attention" ? "Needs attention" : "Normal";
  await h2.addScreening(inst, { student_id: i.student_id, height_cm: i.height_cm, weight_kg: i.weight_kg, vision: i.vision, checkup: `Dental: ${i.dental}`, screened_on: today(), status });
  const bmi = i.height_cm && i.weight_kg ? Math.round((i.weight_kg / (i.height_cm / 100) ** 2) * 10) / 10 : null;
  let told = 0;
  if (status === "Referred") {
    const owner = (await whoAmI(inst, me)).name; const full = await ready132();
    const open = (check(await supabaseAdmin.from("welfare_cases").select("referred_to").eq("institution_id", inst).eq("student_id", i.student_id).eq("status", "Open").limit(20)) ?? []) as { referred_to: string }[];
    for (const [needed, to, why] of [[eyes, "Ophthalmologist", `Screening: vision ${i.vision}`], [teeth, "Dentist", "Screening: dental check"]] as const) {
      if (!needed || open.some((c) => c.referred_to === to)) continue;
      check(await supabaseAdmin.from("welfare_cases").insert({ institution_id: inst, student_id: i.student_id, referred_to: to, owner, ...(full ? { why: why.slice(0, 200) } : {}) }).select("id"));
    }
    const s = await student(inst, i.student_id);
    told = (await tellFamily(inst, s.id, SUBJECT.screening, `${s.name}'s school health screening suggests a visit to a doctor. Open Health in the parent app, or call the school nurse.`, from, { text: true }).catch(() => ({ app: 0 }))).app;
  }
  return { bmi, band: bmiBand(bmi), status, told };
}

// ═════════════ incidents ═════════════
export async function incidents(inst: string) {
  const [x, year] = await Promise.all([cam.firstAid(inst), currentYearStart(inst)]);
  const on = today();
  return {
    date: on, year_start: year,
    counts: { open: x.items.filter((i) => i.status !== "Closed").length, month: x.items.filter((i) => i.incident_date.startsWith(on.slice(0, 7))).length, serious: x.items.filter((i) => i.severity === "Serious" && i.incident_date >= year).length },
    students: x.students, items: x.items,
  };
}
async function currentYearStart(inst: string) {
  const y = (check(await supabaseAdmin.from("academic_years").select("start_date").eq("institution_id", inst).eq("is_current", true).maybeSingle()) as { start_date: string | null } | null)?.start_date;
  return y ?? `${today().slice(0, 4)}-01-01`;
}
export const TOLD = ["By phone", "In person", "Note in diary", "Parent app message", "Not yet"] as const;
export async function addIncident(inst: string, input: unknown, from: Sender) {
  const i = z.object({ student_id: uid, what: z.string().trim().min(3, "Say what happened.").max(160), place: z.string().trim().max(60).optional(), severity: z.enum(["Minor", "Moderate", "Serious"]), incident_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), incident_time: z.string().optional(), first_aid_given: z.string().optional(), parent_told: z.enum(TOLD), witnesses: z.string().optional() }).strict().parse(input);
  if (i.incident_date > today()) throw new HttpError(400, "The date is in the future.");
  const at = new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" });
  const told = i.parent_told === "Not yet" ? "" : i.parent_told === "Note in diary" ? "Note in diary" : `${at} · ${i.parent_told.toLowerCase()}`;
  const { parent_told: how, ...rest } = i;
  // the time is a column of migration 132; until then the report is saved without it
  if (!(await ready132())) delete rest.incident_time;
  const made = await cam.addFirstAid(inst, { ...rest, parent_told: told });
  if (how === "Parent app message") {
    const s = await student(inst, i.student_id);
    await tellFamily(inst, s.id, SUBJECT.incident, `The school has recorded an incident involving ${s.name}. Please call the school nurse.`, from, { text: true }).catch((err) => console.error("Incident message failed:", err instanceof Error ? err.message : err));
  }
  return made;
}
export const setIncident = (inst: string, id: string, input: unknown) => cam.setFirstAid(inst, uid.parse(id), input);
