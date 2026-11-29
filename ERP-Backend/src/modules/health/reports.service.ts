import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { ready132 } from "./health-rules";
import { register, incidents } from "./care.service";
import { alerts, vaccinations } from "./records.service";
import { TOPICS } from "./counselling.service";

/** The five downloads. The counselling summary is counts only: no names, no notes, no free text. */
export interface Sheet { filename: string; header: string[]; rows: (string | number)[][] }

/** Who referred, as one of a few kinds: what was typed may name a person. */
export function sourceOf(referred: string) {
  const r = referred.toLowerCase();
  if (/^incident|^ir-\d/.test(r)) return "Incident";
  if (/parent|mother|father|guardian/.test(r)) return "Parent";
  if (/teacher/.test(r)) return "Teacher";
  if (/nurse/.test(r)) return "Nurse";
  if (/self|student/.test(r)) return "Self";
  return "Other";
}
export function summarise(list: { about?: string | null; referred_by: string; status: string }[]) {
  const g = new Map<string, { topic: string; source: string; scheduled: number; done: number; missed: number }>();
  for (const s of list) {
    const topic = TOPICS.find((t) => t === s.about) ?? "Not recorded"; const source = sourceOf(s.referred_by);
    const row = g.get(`${topic}|${source}`) ?? { topic, source, scheduled: 0, done: 0, missed: 0 };
    if (s.status === "Done") row.done++; else if (s.status === "Missed") row.missed++; else row.scheduled++;
    g.set(`${topic}|${source}`, row);
  }
  return [...g.values()].sort((a, b) => a.topic.localeCompare(b.topic) || a.source.localeCompare(b.source));
}
async function counsellingSummary(inst: string) {
  const res = await supabaseAdmin.from("counselling_sessions").select((await ready132()) ? "about, referred_by, status" : "referred_by, status").eq("institution_id", inst).limit(10000);
  return summarise((check(res) ?? []) as unknown as { about?: string; referred_by: string; status: string }[]);
}

const BUILD: Record<string, (inst: string) => Promise<Sheet>> = {
  "infirmary-register": async (inst) => ({ filename: "infirmary-register", header: ["Date", "In", "Student", "Class", "Admission no.", "Complaint", "Treatment", "Out", "Outcome", "Seen by"], rows: (await register(inst)).items.map((v) => [v.visit_date, v.in_time, v.student, v.class_label, v.registration_no, v.complaint, v.treatment, v.out_time, v.status, v.seen_by]) }),
  "allergies-and-conditions": async (inst) => ({ filename: "allergies-and-conditions", header: ["Student", "Class", "Admission no.", "Alert", "What to do", "Parent", "Mobile"], rows: (await alerts(inst)).items.map((a) => [a.name, a.class_label, a.registration_no, a.alert, a.what_to_do, a.parent, a.mobile]) }),
  vaccinations: async (inst) => { const v = await vaccinations(inst); return { filename: "vaccinations", header: ["Student", "Class", "Admission no.", ...v.vaccines], rows: v.items.map((s) => [s.name, s.class_label, s.registration_no, ...v.vaccines.map((n) => s.vax[n]!)]) }; },
  incidents: async (inst) => ({ filename: "incidents", header: ["Ref.", "Date", "Time", "Student", "Class", "What", "Place", "Severity", "First aid", "Parent told", "Witnesses", "Status"], rows: (await incidents(inst)).items.map((i) => [i.code, i.incident_date, i.incident_time ?? "", i.student, i.class_label, i.what, i.place, i.severity, i.first_aid_given ?? "", i.parent_told, i.witnesses ?? "", i.status]) }),
  "counselling-summary": async (inst) => ({ filename: "counselling-summary", header: ["Topic", "Referred by", "Scheduled", "Done", "Missed"], rows: (await counsellingSummary(inst)).map((r) => [r.topic, r.source, r.scheduled, r.done, r.missed]) }),
};
export const REPORTS = Object.keys(BUILD);

export async function report(inst: string, key: string): Promise<Sheet> {
  const build = Object.hasOwn(BUILD, key) ? BUILD[key] : undefined;
  if (!build) throw new HttpError(404, "Unknown report.");
  return build(inst);
}
/** How many rows each download would have. */
export async function reportCounts(inst: string) {
  const all = await Promise.all(REPORTS.map(async (key) => [key, (await report(inst, key)).rows.length] as const));
  return { counts: Object.fromEntries(all) };
}
