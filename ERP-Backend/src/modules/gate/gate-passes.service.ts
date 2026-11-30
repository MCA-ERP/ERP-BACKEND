import { randomUUID } from "crypto";
import { z } from "zod";
import { passMoved } from "../hostel/hostel-link";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { emailConfigured, sendEmail } from "../../lib/mailer";
import { fast2smsConfigured, normalizePhone, sendOtpFast2sms, sendSms, smsConfigured } from "../../lib/sms";
import { MAX_ATTEMPTS, CODE_TTL_MS, hashCode, maskEmail, maskPhone, newCode, safeEqualHex } from "../auth/otp";
import { staffList } from "../school/attendance2.service";
import { roster, rosterStudent } from "../school/student-mgmt.service";
import { gateNow, gateToday, passNotice, soft, tellParents, type PassMove } from "../school/gate-shared";
import { mySections } from "../teacher/teacher.service";
import { pupils } from "../teacher/teacher-classes.service";
import { digits10, screen } from "./gate-visitors.service";

/**
 * Gate passes for students, staff and material, on the same `gate_passes` records as the School Admin. A student leaves
 * only with an adult on the pickup list, or with someone the parent has cleared with a one-time code; the class teacher
 * then approves. The gate desk itself never approves a pass.
 */
const uid = z.string().uuid("Invalid id.");
const txt = (n: number) => z.string().trim().max(n);
const hm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a time like 15:30.");
export const REASONS = ["Medical / doctor's appointment", "Fever / unwell", "Family function", "Family emergency", "Other"] as const;
const PARENTS = ["Father", "Mother"];

export interface Pass {
  id: string; code: string; for_kind: "Student" | "Staff" | "Material"; person_ref: string | null; name: string; class_dept: string; reason: string; out_at: string | null; picked_up_by: string; pass_date: string; status: string;
  collector_name: string; collector_relation: string; collector_mobile: string; pickup_via: string; otp_to: string; details: string; requested_at: string | null; return_by: string | null; returned_at: string | null; items: string; returnable: boolean; request_id: string | null;
  quantity: number; going_to: string; vehicle_no: string; back_on: string | null; returned_on: string | null; decided_by: string | null;
}
const COLS = "id, code, for_kind, person_ref, name, class_dept, reason, out_at, picked_up_by, pass_date, status, collector_name, collector_relation, collector_mobile, pickup_via, otp_to, details, requested_at, return_by, returned_at, items, returnable, request_id, quantity, going_to, vehicle_no, back_on, returned_on, decided_by";
const PLAIN = "id, code, for_kind, person_ref, name, class_dept, reason, out_at, picked_up_by, pass_date, status";
const OPEN = ["Pending approval", "Expected", "Left"];

/** The school's passes, newest first (without the gate's own columns until migration 127 is applied). */
export async function passes(inst: string, kinds: Pass["for_kind"][]): Promise<Pass[]> {
  const run = (cols: string) => supabaseAdmin.from("gate_passes").select(cols).eq("institution_id", inst).in("for_kind", kinds).order("pass_date", { ascending: false }).order("code", { ascending: false }).limit(3000);
  let r = await run(COLS);
  if (r.error && /does not exist|schema cache/i.test(r.error.message)) r = await run(PLAIN);
  return (check(r) as unknown as Partial<Pass>[]).map((x) => ({ collector_name: "", collector_relation: "", collector_mobile: "", pickup_via: "", otp_to: "", details: "", requested_at: null, return_by: null, returned_at: null, items: "", returnable: false, request_id: null, quantity: 1, going_to: "", vehicle_no: "", back_on: null, returned_on: null, decided_by: null, ...x })) as Pass[];
}
/** Today's passes, plus any from before that are still open. A returnable item or a staff member still out stays listed. */
export const stillShown = (p: { pass_date: string; status: string; for_kind: string; returnable: boolean }, today: string) =>
  p.pass_date === today || (OPEN.includes(p.status) && !(p.status === "Left" && (p.for_kind !== "Staff" && !p.returnable)));

export const nextCode = (prefix: string, codes: string[], floor: number) => prefix + String(Math.max(floor, ...codes.filter((c) => c.startsWith(prefix)).map((c) => Number(c.slice(prefix.length)) || 0)) + 1).padStart(4, "0");
const PREFIX = { Student: ["GP-S-", 230], Staff: ["GP-T-", 118], Material: ["GP-M-", 0] } as const;
export async function insertPass(inst: string, kind: Pass["for_kind"], row: Record<string, unknown>) {
  const [prefix, floor] = PREFIX[kind];
  for (let tries = 0; tries < 4; tries++) {
    const have = check(await supabaseAdmin.from("gate_passes").select("code").eq("institution_id", inst).eq("for_kind", kind).like("code", `${prefix}%`).order("code", { ascending: false }).limit(5000)) as { code: string }[];
    const code = nextCode(prefix, have.map((x) => x.code), floor + tries);
    const r = await supabaseAdmin.from("gate_passes").insert({ institution_id: inst, for_kind: kind, code, ...row }).select("id, code").single();
    if (r.error?.code === "23505") continue;
    return check(r) as { id: string; code: string };
  }
  throw new HttpError(409, "The pass number could not be given. Try again.");
}

// ═════════════ who may collect a student ═════════════
export interface Adult { id: string; name: string; relation: string; mobile: string; email: string }
async function adultsOf(inst: string, studentId: string) {
  const links = (check(await supabaseAdmin.from("student_guardians").select("relation, can_pick_up, guardians:guardian_id!inner(id, institution_id, full_name, phone, email)").eq("student_id", studentId).eq("guardians.institution_id", inst).limit(20)) ?? []) as unknown as { relation: string; can_pick_up: boolean; guardians: { id: string; full_name: string; phone: string; email: string | null } | { id: string; full_name: string; phone: string; email: string | null }[] | null }[];
  return links.map((l) => { const g = Array.isArray(l.guardians) ? l.guardians[0] : l.guardians; return g ? { id: g.id, name: g.full_name, relation: l.relation, mobile: g.phone === "-" ? "" : g.phone, email: g.email ?? "", can_pick_up: l.can_pick_up } : null; }).filter((x): x is Adult & { can_pick_up: boolean } => !!x);
}
/** Parents, and anyone the school marked as allowed to collect. */
export const mayCollect = (a: { relation: string; can_pick_up: boolean }) => PARENTS.includes(a.relation) || a.can_pick_up;
/** Who receives the code: the parents; without any, the guardians allowed to collect. */
export const codeReceivers = <T extends { relation: string; can_pick_up: boolean }>(all: T[]) => { const p = all.filter((a) => PARENTS.includes(a.relation)); return p.length ? p : all.filter((a) => a.can_pick_up); };
const rank = (r: string) => { const i = PARENTS.indexOf(r); return i < 0 ? PARENTS.length : i; };

async function enrolled(inst: string, studentId: string) {
  const s = await rosterStudent(inst, studentId);
  if (!s || !(s.status === "Enrolled" || s.enrol_status === "Enrolled")) throw new HttpError(404, "Student not found.");
  return s;
}
async function classTeacher(inst: string, sectionId: string | null | undefined) {
  if (!sectionId) return null;
  const s = check(await supabaseAdmin.from("sections").select("class_teacher_id, t:class_teacher_id(first_name, last_name)").eq("id", sectionId).eq("institution_id", inst).maybeSingle()) as unknown as { class_teacher_id: string | null; t: { first_name: string; last_name: string } | { first_name: string; last_name: string }[] | null } | null;
  const t = Array.isArray(s?.t) ? s?.t[0] : s?.t;
  return s?.class_teacher_id ? { id: s.class_teacher_id, name: t ? `${t.first_name} ${t.last_name}`.trim() : "Class teacher" } : null;
}
export async function pickupFor(inst: string, studentId: string) {
  const s = await enrolled(inst, uid.parse(studentId));
  const [all, teacher] = await Promise.all([adultsOf(inst, s.id), classTeacher(inst, s.section_id)]);
  all.sort((a, b) => rank(a.relation) - rank(b.relation) || a.name.localeCompare(b.name));
  return {
    student: { id: s.id, name: s.name, first_name: s.name.split(" ")[0], class_label: s.class_label },
    authorised: all.filter(mayCollect).map((a) => ({ id: a.id, name: a.name, relation: a.relation, mobile: a.mobile })),
    receivers: codeReceivers(all).filter((a) => a.mobile || a.email).map((a) => ({ id: a.id, name: a.name, relation: a.relation })),
    approver: teacher?.name ?? "",
  };
}

export async function studentBoard(inst: string) {
  const today = gateToday();
  const [ro, list] = await Promise.all([roster(inst), passes(inst, ["Student"])]);
  const kids = ro.items.filter((x) => x.status === "Enrolled" || x.enrol_status === "Enrolled");
  const K = new Map(ro.items.map((x) => [x.id, x]));
  return {
    reasons: REASONS,
    students: kids.slice(0, 5000).map((x) => ({ id: x.id, name: x.name, class_label: x.class_label, admission_no: x.registration_no })),
    items: list.filter((p) => stillShown(p, today)).map((p) => ({ ...p, admission_no: K.get(p.person_ref ?? "")?.registration_no ?? "" })),
  };
}

// ═════════════ the one-time code to the parent ═════════════
export const OTP_GAP_MS = 60_000;
export const OTP_PER_HOUR = 5;
/** Why another code may not be sent yet, from the times the earlier ones went out. Empty when it may. */
export function sendBlock(sent: string[], now: number): string {
  const last = Math.max(0, ...sent.map((t) => Date.parse(t)));
  if (now - last < OTP_GAP_MS) return "A code was just sent. Wait a minute before sending another.";
  if (sent.filter((t) => now - Date.parse(t) < 3_600_000).length >= OTP_PER_HOUR) return "Too many codes were sent for this student. Try again in an hour, or ask the class teacher.";
  return "";
}

async function deliver(inst: string, to: Adult, code: string, collector: string, student: string): Promise<{ channel: "SMS" | "Email" | "Console"; sent_to: string }> {
  const school = (check(await supabaseAdmin.from("institutions").select("name").eq("id", inst).maybeSingle()) as { name: string } | null)?.name ?? "School";
  const mobile = to.mobile ? normalizePhone(to.mobile) : null;
  if (mobile && smsConfigured()) {
    const tpl = (await supabaseAdmin.from("message_templates").select("provider_template_id").eq("key", "gate_pickup_otp").eq("channel", "sms").eq("is_active", true).maybeSingle()).data as { provider_template_id: string | null } | null;
    if (tpl?.provider_template_id) {
      try { await sendSms({ to: to.mobile, templateId: tpl.provider_template_id, variables: { school_name: school, otp: code, collector, student } }); return { channel: "SMS", sent_to: maskPhone(to.mobile) }; }
      catch (err) { console.error("Pickup code SMS failed:", err instanceof Error ? err.message : err); }
    }
  }
  if (mobile && fast2smsConfigured()) {
    try { await sendOtpFast2sms(to.mobile, code); return { channel: "SMS", sent_to: maskPhone(to.mobile) }; }
    catch (err) { console.error("Pickup code SMS failed:", err instanceof Error ? err.message : err); }
  }
  if (to.email && emailConfigured()) {
    await sendEmail({ to: to.email, fromName: school, subject: `Pickup code for ${student}`, text: `Hello ${to.name},\n\n${collector} is at the school gate to collect ${student}.\n\nCode: ${code} (valid for 10 minutes).\n\nShare it only if you agree. If you did not expect this, do not share it and call the school.\n\n${school}` });
    return { channel: "Email", sent_to: maskEmail(to.email) };
  }
  if (process.env.NODE_ENV !== "production") { console.warn(`[DEV ONLY] Pickup code for ${student}: ${code}`); return { channel: "Console", sent_to: "the backend console (development only)" }; }
  throw new HttpError(503, "The code cannot be sent: SMS and email are not set up. Ask a listed adult to collect the student.");
}

const otpBody = z.object({
  student_id: uid,
  guardian_id: uid,
  collector_name: txt(80).min(2, "Enter the name of the person collecting."),
  collector_relation: txt(40).min(2, "Enter how they are related."),
  collector_mobile: txt(20).refine((s) => /^\+?[\d\s-]+$/.test(s) && digits10(s).length === 10, "Enter their 10-digit mobile number."),
  not_listed_person: z.boolean().optional(),
}).strict();

export async function sendPickupCode(inst: string, me: string, input: unknown) {
  const i = otpBody.parse(input);
  const s = await enrolled(inst, i.student_id);
  const all = await adultsOf(inst, s.id);
  // the receiver is looked up among this student's own parents: an id from the browser reaches nobody else
  const to = codeReceivers(all).find((a) => a.id === i.guardian_id);
  if (!to) throw new HttpError(404, "Choose one of this student's parents.");
  if (all.some((a) => digits10(a.mobile) === digits10(i.collector_mobile))) throw new HttpError(409, "That mobile number belongs to a parent or guardian on record. Choose them from the list, or enter the collector's own number.");
  await screen(inst, i.collector_name, i.collector_mobile, !!i.not_listed_person);
  const since = new Date(Date.now() - 3_600_000).toISOString();
  const earlier = check(await supabaseAdmin.from("gate_otps").select("created_at").eq("institution_id", inst).eq("student_id", s.id).gte("created_at", since).limit(50)) as { created_at: string }[];
  const block = sendBlock(earlier.map((x) => x.created_at), Date.now());
  if (block) throw new HttpError(429, block);
  // an earlier code stops working the moment a new one is asked for
  check(await supabaseAdmin.from("gate_otps").update({ expires_at: new Date().toISOString() }).eq("institution_id", inst).eq("student_id", s.id).is("used_at", null).gt("expires_at", new Date().toISOString()).select("id"));
  const id = randomUUID(); const code = newCode();
  check(await supabaseAdmin.from("gate_otps").insert({ id, institution_id: inst, student_id: s.id, guardian_id: to.id, collector_name: i.collector_name, collector_relation: i.collector_relation, collector_mobile: i.collector_mobile, code_hash: hashCode(code, id), expires_at: new Date(Date.now() + CODE_TTL_MS).toISOString(), created_by: me }).select("id"));
  const sent = await deliver(inst, to, code, i.collector_name, s.name);
  check(await supabaseAdmin.from("gate_otps").update({ channel: sent.channel, delivered: true }).eq("id", id).eq("institution_id", inst).select("id"));
  // the app notice never carries the code: the school office can read parent messages
  await tellParents(inst, s.id, "Gate · pickup code sent", `${i.collector_name} (${i.collector_relation}) is at the gate to collect ${s.name}. A code was sent to ${to.name}. Share it only if you agree.`, me);
  return { otp_id: id, sent_to: `${to.name} · ${sent.sent_to}`, channel: sent.channel, minutes: Math.round(CODE_TTL_MS / 60_000) };
}

interface Otp { id: string; student_id: string; guardian_id: string; collector_name: string; collector_relation: string; collector_mobile: string; code_hash: string; expires_at: string; attempts: number; used_at: string | null }
/** Why a code row can no longer be tried. Empty when it can. */
export function codeDead(o: { expires_at: string; attempts: number; used_at: string | null }, now: number): string {
  if (o.used_at) return "That code was already used.";
  if (Date.parse(o.expires_at) <= now) return "The code has expired. Send a new one.";
  if (o.attempts >= MAX_ATTEMPTS) return "Too many wrong tries. Send a new code.";
  return "";
}
/** Checks the code the parent shared, counting each try, and marks it used. */
async function useCode(inst: string, studentId: string, otpId: string, code: string): Promise<Otp> {
  const o = check(await supabaseAdmin.from("gate_otps").select("id, student_id, guardian_id, collector_name, collector_relation, collector_mobile, code_hash, expires_at, attempts, used_at").eq("id", otpId).eq("institution_id", inst).eq("student_id", studentId).maybeSingle()) as Otp | null;
  if (!o) throw new HttpError(404, "Send a code to the parent first.");
  const dead = codeDead(o, Date.now());
  if (dead) throw new HttpError(400, dead);
  // the count moves before the comparison, and only from the value read, so parallel guesses cannot share a try
  const counted = check(await supabaseAdmin.from("gate_otps").update({ attempts: o.attempts + 1 }).eq("id", o.id).eq("institution_id", inst).eq("attempts", o.attempts).select("id")) as unknown[];
  if (!counted.length) throw new HttpError(409, "Try the code again.");
  if (!safeEqualHex(hashCode(code, o.id), o.code_hash)) throw new HttpError(400, o.attempts + 1 >= MAX_ATTEMPTS ? "Wrong code. Send a new one." : `Wrong code. ${MAX_ATTEMPTS - o.attempts - 1} tries left.`);
  const used = check(await supabaseAdmin.from("gate_otps").update({ used_at: new Date().toISOString() }).eq("id", o.id).eq("institution_id", inst).is("used_at", null).select("id")) as unknown[];
  if (!used.length) throw new HttpError(409, "That code was already used.");
  return o;
}

const studentBody = z.object({
  student_id: uid,
  guardian_id: uid.optional(),
  otp_id: uid.optional(),
  // named so the audit log hides it
  otp_token: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code.").optional(),
  reason: z.enum(REASONS),
  details: txt(200).optional(),
  request_id: uid.optional(),
}).strict().refine((x) => !!x.guardian_id !== !!(x.otp_id && x.otp_token), "Choose who is collecting: a listed adult, or someone else with the parent's code.");

export async function requestStudentPass(inst: string, me: string, input: unknown) {
  const i = studentBody.parse(input);
  const s = await enrolled(inst, i.student_id);
  const today = gateToday();
  const open = (await passes(inst, ["Student"])).find((p) => p.person_ref === s.id && p.pass_date === today && ["Pending approval", "Expected"].includes(p.status));
  if (open) throw new HttpError(409, `${s.name} already has gate pass ${open.code} today.`);
  if (i.request_id) {
    const r = check(await supabaseAdmin.from("parent_requests").select("id").eq("id", i.request_id).eq("institution_id", inst).eq("student_id", s.id).eq("kind", "app").eq("req_type", "Early pickup").eq("status", "Sent").maybeSingle());
    if (!r) throw new HttpError(409, "That pickup request is no longer waiting.");
  }
  let who: { guardian_id: string | null; name: string; relation: string; mobile: string; via: "Authorised" | "OTP"; otp_to?: string };
  if (i.guardian_id) {
    const a = (await adultsOf(inst, s.id)).filter(mayCollect).find((x) => x.id === i.guardian_id);
    if (!a) throw new HttpError(403, "That person is not on this student's pickup list.");
    await screen(inst, a.name, a.mobile, true);
    who = { guardian_id: a.id, name: a.name, relation: a.relation, mobile: a.mobile, via: "Authorised" };
  } else {
    // the collector is the one the code was sent for, not whatever the browser says now
    const o = await useCode(inst, s.id, i.otp_id!, i.otp_token!);
    await screen(inst, o.collector_name, o.collector_mobile, true);
    const to = (await adultsOf(inst, s.id)).find((x) => x.id === o.guardian_id)?.relation ?? "Parent";
    who = { guardian_id: null, name: o.collector_name, relation: o.collector_relation, mobile: o.collector_mobile, via: "OTP", otp_to: to.slice(0, 20) };
  }
  const teacher = await classTeacher(inst, s.section_id);
  const made = await insertPass(inst, "Student", {
    person_ref: s.id, name: s.name, class_dept: s.class_label, reason: i.reason, details: i.details ?? "", pass_date: today, requested_at: gateNow(), status: "Pending approval",
    picked_up_by: `${who.name} · ${who.relation}`.slice(0, 80), guardian_id: who.guardian_id, collector_name: who.name, collector_relation: who.relation, collector_mobile: who.mobile, pickup_via: who.via, otp_to: who.otp_to ?? "", request_id: i.request_id ?? null, created_by: me,
  });
  if (i.request_id) check(await supabaseAdmin.from("parent_requests").update({ status: "Pass issued" }).eq("id", i.request_id).eq("institution_id", inst).select("id"));
  await tellParents(inst, s.id, "Gate pass requested", `${who.name} (${who.relation}) asked to collect ${s.name}: ${i.details || i.reason} · gate pass ${made.code}. Waiting for ${teacher?.name ?? "the school office"} to approve.`, me);
  return { ...made, approver: teacher?.name ?? "the School Admin (no class teacher is set)" };
}

// ═════════════ staff and material ═════════════
export const STAFF_REASONS = ["Bank work", "Doctor's appointment", "DEO / board office", "Official purchase", "Child's school", "Personal work", "Other"] as const;
/** Every staff member with the designation shown under their name. */
export async function people(inst: string) {
  const [staff, d] = await Promise.all([staffList(inst), supabaseAdmin.from("user_profiles").select("id, designation, roles:role_id(display_name)").eq("institution_id", inst).limit(5000)]);
  const D = new Map((check(d) as unknown as { id: string; designation: string | null; roles: { display_name: string } | { display_name: string }[] | null }[]).map((x) => [x.id, x.designation || (Array.isArray(x.roles) ? x.roles[0] : x.roles)?.display_name || ""]));
  return staff.map((s) => ({ id: s.id, name: s.name, emp_code: s.emp_code, department: s.department, designation: D.get(s.id) || s.department }));
}
export async function staffBoard(inst: string) {
  const [staff, list] = await Promise.all([people(inst), passes(inst, ["Staff"])]);
  const today = gateToday(); const S = new Map(staff.map((s) => [s.id, s]));
  return {
    reasons: STAFF_REASONS,
    staff: staff.map((s) => ({ id: s.id, name: s.name, designation: s.designation })),
    items: list.filter((p) => stillShown(p, today)).map((p) => ({ ...p, designation: S.get(p.person_ref ?? "")?.designation ?? p.class_dept, approver: S.get(p.decided_by ?? "")?.name ?? "" })),
  };
}
export async function requestStaffPass(inst: string, me: string, input: unknown) {
  const i = z.object({ staff_id: uid, reason: z.enum(STAFF_REASONS), out_at: hm, return_by: hm }).strict().parse(input);
  if (i.return_by <= i.out_at) throw new HttpError(400, "Back-by must be after the time out.");
  const p = (await people(inst)).find((s) => s.id === i.staff_id);
  if (!p) throw new HttpError(404, "Staff member not found.");
  const today = gateToday();
  if ((await passes(inst, ["Staff"])).some((x) => x.person_ref === p.id && x.pass_date === today && ["Pending approval", "Expected", "Left"].includes(x.status))) throw new HttpError(409, `${p.name} already has an open gate pass today.`);
  return insertPass(inst, "Staff", { person_ref: p.id, name: p.name, class_dept: p.designation.slice(0, 40), reason: i.reason, out_at: i.out_at, return_by: i.return_by, pass_date: today, requested_at: gateNow(), status: "Pending approval", created_by: me });
}

/** The passes of the last two months, and anything still outside. */
export const materialShown = (p: { pass_date: string; status: string; returnable: boolean }, today: string) =>
  (p.returnable && p.status === "Left") || Date.parse(today) - Date.parse(p.pass_date) <= 60 * 86400000;
export async function materialBoard(inst: string) {
  const today = gateToday();
  return { today, items: (await passes(inst, ["Material"])).filter((p) => materialShown(p, today)) };
}
export const materialBody = z.object({
  items: txt(300).min(2, "List the material."),
  quantity: z.number().int().min(1, "Enter the quantity.").max(100000),
  returnable: z.boolean(),
  going_to: txt(80).min(2, "Say where it is going."),
  carried_by: txt(80).min(2, "Enter who is carrying it."),
  vehicle_no: txt(20).optional(),
  back_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose the date it comes back.").optional(),
}).strict().refine((x) => !x.returnable || !!x.back_on, "Choose the date it is expected back.");
/** Material leaves as soon as the desk issues its pass; a returnable one stays open until it is back. */
export async function requestMaterialPass(inst: string, me: string, input: unknown) {
  const i = materialBody.parse(input);
  const today = gateToday();
  if (i.returnable && i.back_on! < today) throw new HttpError(400, "The expected-back date has already passed.");
  const now = gateNow();
  return insertPass(inst, "Material", {
    name: i.carried_by, class_dept: i.going_to.slice(0, 40), going_to: i.going_to, items: i.items, quantity: i.quantity, returnable: i.returnable, back_on: i.returnable ? i.back_on : null, vehicle_no: (i.vehicle_no ?? "").toUpperCase(),
    reason: i.returnable ? "Returnable material" : "Non-returnable material", pass_date: today, requested_at: now, out_at: now, status: "Left", created_by: me,
  });
}

/** What the gate desk may do to a pass: let it out, take it back, or cancel one not used. Approving is not among them. */
export function gateMove(p: { status: string; for_kind: string; returnable: boolean }, action: "left" | "returned" | "cancel"): { from: string[]; to: string } {
  if (action === "left") return { from: ["Expected"], to: "Left" };
  if (action === "cancel") return { from: ["Pending approval", "Expected"], to: "Cancelled" };
  if (p.for_kind !== "Staff" && !p.returnable) throw new HttpError(409, "This pass does not come back.");
  return { from: ["Left"], to: "Returned" };
}
export async function passAction(inst: string, me: string, id: string, input: unknown) {
  const { action } = z.object({ action: z.enum(["left", "returned", "cancel"]) }).strict().parse(input);
  const p = check(await supabaseAdmin.from("gate_passes").select("code, for_kind, person_ref, name, picked_up_by, status, returnable, pass_date").eq("id", uid.parse(id)).eq("institution_id", inst).maybeSingle()) as { code: string; for_kind: string; person_ref: string | null; name: string; picked_up_by: string; status: string; returnable: boolean; pass_date: string } | null;
  if (!p) throw new HttpError(404, "Gate pass not found.");
  const move = gateMove(p, action); const at = gateNow();
  // an outing or home leave approved ahead of time opens on its own day
  if (action === "left" && p.pass_date > gateToday()) throw new HttpError(409, "This pass is for a later day.");
  const patch = { status: move.to, ...(action === "left" ? { out_at: at } : {}), ...(action === "returned" ? { returned_at: at, returned_on: gateToday() } : {}) };
  const r = check(await supabaseAdmin.from("gate_passes").update(patch).eq("id", id).eq("institution_id", inst).in("status", move.from).select("id")) as unknown[];
  if (!r.length) throw new HttpError(409, p.status === "Pending approval" ? "This pass is still waiting for approval." : "That can't be done in its current state.");
  const note = p.for_kind === "Student" && p.person_ref ? passNotice(action as PassMove, p, at) : null;
  if (note) await tellParents(inst, p.person_ref!, note[0], note[1], me);
  if (p.for_kind === "Student") await passMoved(inst, id, action, at, me);
  return { ok: true };
}

// ═════════════ pickup requests from the parent app ═════════════
/** The parent app writes "date at time · collector (mobile) · note". */
export function parsePickup(details: string) {
  const m = details.match(/^(\d{4}-\d{2}-\d{2}) at (\d{2}:\d{2}) · (.+?) \((\+?[\d\s-]+)\)(?: · (.*))?$/);
  return m ? { date: m[1], time: m[2], collector: m[3], phone: m[4].trim(), note: m[5] ?? "" } : { date: "", time: "", collector: "", phone: "", note: details };
}
export async function pickupRequests(inst: string) {
  const since = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const [r, ro] = await Promise.all([
    supabaseAdmin.from("parent_requests").select("id, code, details, student_id, raised_on, status, g:guardian_id(full_name)").eq("institution_id", inst).eq("kind", "app").eq("req_type", "Early pickup").gte("raised_on", since).order("raised_on", { ascending: false }).limit(1000),
    roster(inst),
  ]);
  const K = new Map(ro.items.map((x) => [x.id, x]));
  const today = gateToday();
  return {
    items: (check(r) as unknown as { id: string; code: string; details: string; student_id: string | null; raised_on: string; status: string; g: { full_name: string } | { full_name: string }[] | null }[]).map((x) => {
      const s = K.get(x.student_id ?? ""); const d = parsePickup(x.details); const g = Array.isArray(x.g) ? x.g[0] : x.g;
      return { id: x.id, code: x.code, student_id: x.student_id ?? "", student: s?.name ?? "", class_label: s?.class_label ?? "", parent: g?.full_name ?? "", ...d, raised_on: x.raised_on, status: x.status, due: x.status === "Sent" && (!d.date || d.date >= today) };
    }),
  };
}
export async function declinePickup(inst: string, me: string, id: string, input: unknown) {
  const { reason } = z.object({ reason: txt(200).min(3, "Tell the parent why.") }).strict().parse(input);
  const r = check(await supabaseAdmin.from("parent_requests").update({ status: "Declined" }).eq("id", uid.parse(id)).eq("institution_id", inst).eq("kind", "app").eq("req_type", "Early pickup").eq("status", "Sent").select("student_id, code")) as { student_id: string | null; code: string }[];
  if (!r.length) throw new HttpError(409, "That request is already decided.");
  if (r[0].student_id) await tellParents(inst, r[0].student_id, "Gate · pickup request declined", `Request ${r[0].code}: ${reason}`, me);
  return { ok: true };
}

// ═════════════ the class teacher's approval (Teacher portal) ═════════════
export async function teacherPasses(inst: string, me: string) {
  const m = await mySections(inst, me);
  const kids = await pupils(inst, m.classTeacherOf);
  if (!kids.length) return { is_class_teacher: m.classTeacherOf.length > 0, items: [], waiting: 0 };
  const ids = kids.map((k) => k.id);
  const since = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10);
  const list = soft<Pass>(await supabaseAdmin.from("gate_passes").select(COLS).eq("institution_id", inst).eq("for_kind", "Student").in("person_ref", ids).gte("pass_date", since).order("pass_date", { ascending: false }).order("code", { ascending: false }).limit(500));
  return { is_class_teacher: true, items: list, waiting: list.filter((p) => p.status === "Pending approval").length };
}
export async function teacherDecide(inst: string, me: string, id: string, input: unknown) {
  const { action } = z.object({ action: z.enum(["approve", "reject"]) }).strict().parse(input);
  const m = await mySections(inst, me);
  const mine = new Set((await pupils(inst, m.classTeacherOf)).map((k) => k.id));
  const p = check(await supabaseAdmin.from("gate_passes").select("code, for_kind, person_ref, name, picked_up_by, pass_date").eq("id", uid.parse(id)).eq("institution_id", inst).maybeSingle()) as { code: string; for_kind: string; person_ref: string | null; name: string; picked_up_by: string; pass_date: string } | null;
  if (!p || p.for_kind !== "Student" || !p.person_ref || !mine.has(p.person_ref)) throw new HttpError(404, "Gate pass not found.");
  if (action === "approve" && p.pass_date < gateToday()) throw new HttpError(409, "That pass was for an earlier day. Reject it.");
  const r = check(await supabaseAdmin.from("gate_passes").update({ status: action === "approve" ? "Expected" : "Rejected", decided_by: me, decided_at: new Date().toISOString() }).eq("id", id).eq("institution_id", inst).eq("status", "Pending approval").select("id")) as unknown[];
  if (!r.length) throw new HttpError(409, "That was already decided.");
  const note = passNotice(action, p, gateNow());
  if (note) await tellParents(inst, p.person_ref, note[0], note[1], me);
  await passMoved(inst, id, action, gateNow(), me);
  return { ok: true };
}
