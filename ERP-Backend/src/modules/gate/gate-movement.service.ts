import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { lateAfter } from "../school/attendance2.service";
import { roster, rosterStudent } from "../school/student-mgmt.service";
import { gateNow, gateToday, soft, tellParents } from "../school/gate-shared";
import { schoolTextChannels, sendSchoolText } from "../messaging/messaging.service";
import { inCampus, rows } from "./gate-visitors.service";
import { passes, people, type Pass } from "./gate-passes.service";

/**
 * Movement at the gate: the head count, staff in and out, late arrivals and the day's gate log. Attendance is the
 * school's own student and staff attendance; a late arrival recorded here marks the student Late in it.
 */
const uid = z.string().uuid("Invalid id.");
const mins = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
/** Staff are late when they come in after this. */
export const STAFF_LATE_AFTER = "08:00";
const PRESENT = ["P", "L", "H"];
const enrolled = async (inst: string) => (await roster(inst)).items.filter((x) => x.status === "Enrolled" || x.enrol_status === "Enrolled");
const cls = (label: string) => (label ? `Class ${label.replace(/^(Grade|Class)\s+/i, "")}` : "");

// ═════════════ staff in and out ═════════════
export type StaffNow = "On campus" | "Out on pass" | "On leave" | "Not in";
export function staffState(a: { status: string | null; in_time: string; out_time: string } | undefined, onLeave: boolean, outOnPass: boolean): StaffNow {
  if (outOnPass) return "Out on pass";
  if (a && PRESENT.includes(a.status ?? "") && !a.out_time) return "On campus";
  if (onLeave || a?.status === "V") return "On leave";
  return "Not in";
}
export const staffLate = (status: string | null | undefined, inTime: string) => status === "L" || (!!inTime && inTime > STAFF_LATE_AFTER);

export async function staffDay(inst: string) {
  const today = gateToday();
  const [staff, att, leave, list] = await Promise.all([
    people(inst),
    supabaseAdmin.from("staff_attendance").select("staff_id, status, in_time, out_time").eq("institution_id", inst).eq("att_date", today).limit(10000),
    supabaseAdmin.from("leave_requests").select("profile_id").eq("institution_id", inst).eq("status", "Approved").eq("half_day", false).lte("from_date", today).gte("to_date", today).limit(5000),
    passes(inst, ["Staff"]),
  ]);
  const A = new Map((check(att) as { staff_id: string; status: string; in_time: string | null; out_time: string | null }[]).map((x) => [x.staff_id, { status: x.status, in_time: x.in_time?.slice(0, 5) ?? "", out_time: x.out_time?.slice(0, 5) ?? "" }]));
  const L = new Set((check(leave) as { profile_id: string }[]).map((x) => x.profile_id));
  const items = staff.map((s) => {
    const a = A.get(s.id);
    const mine = list.filter((p) => p.person_ref === s.id && p.pass_date === today && ["Left", "Returned"].includes(p.status));
    const out = mine.find((p) => p.status === "Left");
    const trips = mine.map((p) => `${p.out_at ?? ""}${p.returned_at ? ` – ${p.returned_at}` : p.return_by ? ` · back by ${p.return_by}` : ""}`).join(", ");
    return { id: s.id, name: s.name, designation: s.designation, emp_code: s.emp_code, in_time: a?.in_time ?? "", late: staffLate(a?.status, a?.in_time ?? ""), pass: trips, now: staffState(a, L.has(s.id), !!out) };
  });
  return { date: today, late_after: STAFF_LATE_AFTER, items };
}

// ═════════════ who is on campus now ═════════════
export function studentCount(enrolledIds: string[], marks: { student_id: string; status: string }[], leftIds: string[]) {
  const mine = new Set(enrolledIds);
  const M = new Map(marks.filter((m) => mine.has(m.student_id)).map((m) => [m.student_id, m.status]));
  const left = new Set(leftIds.filter((id) => mine.has(id)));
  // a student who left on a pass is counted out whether or not the register was marked
  const here = [...M].filter(([id, s]) => PRESENT.includes(s) && !left.has(id)).length;
  return { in_school: here, absent: [...M.values()].filter((s) => !PRESENT.includes(s)).length, left: left.size, unmarked: enrolledIds.filter((id) => !M.has(id)).length, marked: M.size };
}

export async function headCount(inst: string) {
  const today = gateToday();
  const [kids, att, studentPasses, staff, visit] = await Promise.all([
    enrolled(inst),
    supabaseAdmin.from("attendance_records").select("student_id, status").eq("institution_id", inst).eq("att_date", today).limit(100000),
    passes(inst, ["Student"]), staffDay(inst), inCampus(inst),
  ]);
  const left = studentPasses.filter((p) => p.pass_date === today && p.status === "Left");
  const students = studentCount(kids.map((k) => k.id), check(att) as { student_id: string; status: string }[], left.map((p) => p.person_ref ?? ""));
  const staffIn = staff.items.filter((s) => s.now === "On campus").length;
  const away = staff.items.filter((s) => s.now === "On leave" || s.now === "Out on pass");
  return {
    time: gateNow(),
    students: students.in_school, absent: students.absent, left_early: students.left, unmarked: students.unmarked,
    staff: staffIn, staff_leave: away.filter((s) => s.now === "On leave").length, staff_pass: away.filter((s) => s.now === "Out on pass").length, staff_not_in: staff.items.filter((s) => s.now === "Not in").length,
    visitors: visit.people, badges_out: visit.items.filter((v) => v.badge).length,
    total: students.in_school + staffIn + visit.people,
    left: left.map((p) => ({ id: p.id, name: p.name, class_label: cls(p.class_dept), reason: p.details || p.reason, with: p.collector_name || p.picked_up_by, at: p.out_at ?? "" })),
    away: away.map((s) => ({ id: s.id, name: s.name, designation: s.designation, now: s.now })),
  };
}

// ═════════════ late arrivals ═════════════
interface Late { id: string; student_id: string; arrived_at: string; late_min: number; reason: string; parent_state: string; sms: boolean; late_date: string }
export async function lateRows(inst: string, from: string) {
  return soft<Late>(await supabaseAdmin.from("gate_late_arrivals").select("id, student_id, arrived_at, late_min, reason, parent_state, sms, late_date").eq("institution_id", inst).gte("late_date", from).order("late_date", { ascending: false }).order("arrived_at").limit(5000));
}
export async function lateArrivals(inst: string) {
  const today = gateToday();
  const [bell, kids, ro, list, att] = await Promise.all([
    lateAfter(inst), enrolled(inst), roster(inst), lateRows(inst, today),
    supabaseAdmin.from("attendance_records").select("student_id").eq("institution_id", inst).eq("att_date", today).eq("status", "L").limit(20000),
  ]);
  const K = new Map(ro.items.map((x) => [x.id, x]));
  // everyone marked Late today, by the register or at the gate
  const all = new Set([...(check(att) as { student_id: string }[]).map((x) => x.student_id), ...list.map((x) => x.student_id)]);
  return {
    date: today, time: gateNow(), bell, school_wide: all.size,
    students: kids.slice(0, 5000).map((x) => ({ id: x.id, name: x.name, class_label: x.class_label })),
    items: list.map((x) => { const s = K.get(x.student_id); return { ...x, student: s?.name ?? "", class_label: cls(s?.class_label ?? ""), admission_no: s?.registration_no ?? "" }; }),
  };
}

/** Why a time cannot be recorded as a late arrival. Empty when it can. */
export function lateBlock(arrived: string, bell: string, now: string): string {
  if (arrived <= bell) return `${arrived} is not after the ${bell} bell.`;
  if (arrived > now) return "The arrival time is later than now.";
  return "";
}

export async function recordLate(inst: string, me: string, mods: string[], input: unknown) {
  const i = z.object({ student_id: uid, arrived_at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a time like 08:30."), reason: z.string().trim().min(2, "Give the reason.").max(160) }).strict().parse(input);
  const s = await rosterStudent(inst, i.student_id);
  if (!s || !(s.status === "Enrolled" || s.enrol_status === "Enrolled")) throw new HttpError(404, "Student not found.");
  const today = gateToday(); const bell = await lateAfter(inst);
  const block = lateBlock(i.arrived_at, bell, gateNow());
  if (block) throw new HttpError(400, block);
  const made = await supabaseAdmin.from("gate_late_arrivals").insert({ institution_id: inst, student_id: s.id, late_date: today, arrived_at: i.arrived_at, late_min: mins(i.arrived_at) - mins(bell), reason: i.reason, recorded_by: me }).select("id").single();
  if (made.error?.code === "23505") throw new HttpError(409, `${s.name} is already recorded as late today.`);
  const row = check(made) as { id: string };
  // the class teacher sees it in the day's register
  check(await supabaseAdmin.from("attendance_records").upsert({ institution_id: inst, student_id: s.id, section_id: s.section_id ?? null, att_date: today, status: "L", marked_by: me, updated_at: new Date().toISOString() }, { onConflict: "student_id,att_date" }).select("id"));
  const told = await tellParents(inst, s.id, "Gate · late arrival", `${s.name} came to school at ${i.arrived_at}, after the ${bell} bell. Reason: ${i.reason}`, me);
  let sms = 0;
  if (mods.includes("sms_whatsapp") && (await schoolTextChannels("gate_late_arrival")).includes("sms")) {
    const g = check(await supabaseAdmin.from("student_guardians").select("guardians:guardian_id!inner(institution_id, phone)").eq("student_id", s.id).eq("guardians.institution_id", inst).limit(10)) as unknown as { guardians: { phone: string } | { phone: string }[] }[];
    const phones = [...new Set(g.map((x) => (Array.isArray(x.guardians) ? x.guardians[0] : x.guardians)?.phone).filter((p): p is string => !!p && p !== "-"))];
    if (phones.length) sms = await sendSchoolText({ key: "gate_late_arrival", institutionId: inst, channels: ["sms"], phones, variables: { student: s.name, time: i.arrived_at }, relatedId: row.id, createdBy: me });
  }
  const parent_state = told || sms ? "Sent" : "No parent";
  check(await supabaseAdmin.from("gate_late_arrivals").update({ parent_state, sms: sms > 0 }).eq("id", row.id).eq("institution_id", inst).select("id"));
  return { parent_state, sms: sms > 0, parents: told };
}

// ═════════════ the gate log ═════════════
export interface LogLine { key: string; time: string; movement: "In" | "Out"; who: string; kind: "Visitor" | "Student" | "Staff" | "Material"; details: string }
export function gateLines(today: string,
  visits: { id: string; visit_date: string; name: string; purpose: string; in_time: string | null; out_time: string | null; badge_no: number | null }[],
  list: Pick<Pass, "id" | "for_kind" | "name" | "code" | "pass_date" | "out_at" | "returned_at" | "returned_on" | "status" | "items" | "collector_name">[],
  late: { id: string; student: string; arrived_at: string; reason: string }[]): LogLine[] {
  const out: LogLine[] = [];
  for (const v of visits.filter((x) => x.visit_date === today)) {
    const who = `Visitor ${v.name}${v.badge_no ? ` (V-${String(v.badge_no).padStart(2, "0")})` : ""}`;
    if (v.in_time) out.push({ key: `vi:${v.id}`, time: v.in_time, movement: "In", who, kind: "Visitor", details: v.purpose });
    if (v.out_time) out.push({ key: `vo:${v.id}`, time: v.out_time, movement: "Out", who, kind: "Visitor", details: "Checked out" });
  }
  for (const p of list) {
    const who = p.for_kind === "Material" ? `Material · ${p.name}` : `${p.for_kind} ${p.name}`;
    if (p.pass_date === today && p.out_at && ["Left", "Returned"].includes(p.status)) out.push({ key: `po:${p.id}`, time: p.out_at, movement: "Out", who, kind: p.for_kind, details: [`Gate pass ${p.code}`, p.for_kind === "Material" ? p.items : p.collector_name && `with ${p.collector_name}`].filter(Boolean).join(" · ") });
    if (p.returned_at && (p.returned_on ?? p.pass_date) === today) out.push({ key: `pi:${p.id}`, time: p.returned_at, movement: "In", who, kind: p.for_kind, details: `Back from ${p.code}` });
  }
  for (const l of late) out.push({ key: `la:${l.id}`, time: l.arrived_at, movement: "In", who: `Student ${l.student}`, kind: "Student", details: `Late arrival · ${l.reason}` });
  return out.sort((a, b) => b.time.localeCompare(a.time));
}
export async function gateLog(inst: string) {
  const today = gateToday();
  const [visits, list, late, ro] = await Promise.all([rows(inst, { date: today }), passes(inst, ["Student", "Staff", "Material"]), lateRows(inst, today), roster(inst)]);
  const K = new Map(ro.items.map((x) => [x.id, x.name]));
  return { date: today, items: gateLines(today, visits, list, late.map((l) => ({ ...l, student: K.get(l.student_id) ?? "" }))) };
}
