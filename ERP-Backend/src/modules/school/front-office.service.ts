import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { createOffer } from "./admission-extra.service";
import { HttpError } from "../../lib/http-error";
import { aadhaarOk, hideAadhaar } from "../../lib/identity";
import { privateLink, storePrivateFile } from "../../lib/private-files";
import { rosterStudent, roster } from "./student-mgmt.service";
import { tellParents } from "./gate-shared";

/**
 * The front desk of a school: enquiries, visitors, appointments, calls and post. One small config per register keeps the
 * five alike: what is stored, how it is checked, how it is sorted, and which status values it may take.
 * Every query is limited to the signed-in school.
 */
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-11-03.");
const time = z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/, "Use a time like 09:30.");
const opt = <T extends z.ZodTypeAny>(t: T) => z.union([t, z.literal(""), z.null()]).optional();
const txt = (max: number) => z.string().trim().max(max);
const clean = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v === "" ? null : v]));

interface Reg {
  table: string;
  select: string;
  order: string[];
  create: z.ZodTypeAny;
  patch: z.ZodTypeAny;
  filters: string[];
}

const REGISTERS: Record<string, Reg> = {
  enquiries: {
    table: "fo_enquiries",
    select: "id, code, visitor, purpose, mobile, assigned_to, enquiry_date, next_followup, status, created_at, staff:assigned_to(first_name, last_name)",
    order: ["enquiry_date", "created_at"],
    filters: ["status"],
    create: z.object({ visitor: txt(150).min(1, "Enter the visitor's name."), purpose: txt(60).min(1), mobile: opt(txt(30)), assigned_to: opt(z.string().uuid()), enquiry_date: date.optional(), next_followup: opt(date) }).strict(),
    patch: z.object({ status: z.enum(["Open", "Follow-up", "Converted", "Closed"]), next_followup: opt(date) }).partial().strict(),
  },
  visitors: {
    table: "fo_visitors",
    select: "id, visit_date, visitor, purpose, details, meeting, id_proof, in_time, out_time, created_at",
    order: ["visit_date", "in_time"],
    filters: [],
    create: z.object({ visit_date: date.optional(), visitor: txt(150).min(1, "Enter the visitor's name."), purpose: txt(60).min(1), details: opt(txt(300)), meeting: opt(txt(150)), id_proof: opt(txt(80)), in_time: opt(time), out_time: opt(time) }).strict(),
    patch: z.object({ out_time: opt(time) }).partial().strict(),
  },
  appointments: {
    table: "fo_appointments",
    select: "id, code, with_whom, visitor, purpose, appt_date, appt_time, status, created_at",
    order: ["appt_date", "appt_time"],
    filters: ["status"],
    create: z.object({ with_whom: txt(80).min(1), visitor: txt(150).min(1, "Enter the visitor's name."), purpose: txt(80).min(1), appt_date: date, appt_time: opt(time) }).strict(),
    patch: z.object({ status: z.enum(["Pending", "Confirmed", "Completed", "Cancelled"]) }).partial().strict(),
  },
  calls: {
    table: "fo_calls",
    select: "id, code, direction, caller, number, about, handled_by, duration_min, call_date, follow_up, created_at",
    order: ["call_date", "created_at"],
    filters: ["direction", "follow_up"],
    create: z.object({ direction: z.enum(["Incoming", "Outgoing"]), caller: txt(150).min(1), number: opt(txt(30)), about: txt(100).min(1), handled_by: opt(txt(150)), duration_min: z.number().int().min(0).max(600).optional(), call_date: date.optional(), follow_up: z.enum(["Not needed", "Callback due", "Done"]).optional() }).strict(),
    patch: z.object({ follow_up: z.enum(["Not needed", "Callback due", "Done"]) }).partial().strict(),
  },
  post: {
    table: "fo_post",
    select: "id, code, direction, party, post_type, courier, handled_by, post_date, status, created_at",
    order: ["post_date", "created_at"],
    filters: ["direction", "status"],
    create: z.object({ direction: z.enum(["Incoming", "Outgoing"]), party: txt(150).min(1), post_type: txt(40).min(1), courier: opt(txt(60)), handled_by: opt(txt(150)), post_date: date.optional(), status: z.enum(["Delivered", "In transit", "Pending dispatch"]).optional() }).strict(),
    patch: z.object({ status: z.enum(["Delivered", "In transit", "Pending dispatch"]) }).partial().strict(),
  },
  complaints: {
    table: "fo_complaints",
    select: "id, code, raised_by, about, details, department, assigned_to, raised_on, status, created_at, staff:assigned_to(first_name, last_name)",
    order: ["raised_on", "created_at"],
    filters: ["status"],
    create: z.object({ raised_by: txt(150).min(1, "Enter who raised it."), about: txt(60).min(1), details: opt(txt(500)), department: txt(60).min(1, "Choose the department."), assigned_to: opt(z.string().uuid()), raised_on: date.optional() }).strict(),
    patch: z.object({ status: z.enum(["Open", "In progress", "Resolved"]) }).partial().strict(),
  },
  "gate-passes": {
    table: "fo_gate_passes",
    select: "id, code, kind, person_name, class_dept, section, admission_no, student_id, pass_kind, in_time, gate_pass_id, reason, out_time, picked_up_by, pass_date, status, created_at, staff:decided_by(first_name, last_name)",
    order: ["pass_date", "created_at"],
    filters: ["kind", "status"],
    create: z.object({ kind: z.enum(["Student", "Staff"]), person_name: txt(150).min(1), class_dept: opt(txt(60)), reason: txt(300).min(2, "Give a reason."), out_time: opt(time), picked_up_by: opt(txt(150)), pass_date: date.optional() }).strict(),
    patch: z.object({ status: z.enum(["Awaiting parent", "Pending approval", "Expected", "Left", "Out", "Returned", "Rejected"]), out_time: opt(time) }).partial().strict(),
  },
  tickets: {
    table: "hd_tickets",
    select: "id, code, subject, category, raised_by_name, raised_by_kind, raised_by_phone, department, created_by, priority, assigned_name, status, rating, first_reply_at, resolved_at, created_at, worked_by, resolution_note, bill_name, bill_path",
    order: ["created_at"],
    filters: ["status", "raised_by_kind"],
    create: z.object({ subject: txt(250).min(3, "Write the subject."), category: txt(80).min(1), raised_by_name: txt(150).min(1), raised_by_kind: z.enum(["Parent", "Teacher", "Staff"]), raised_by_phone: opt(txt(30)), department: txt(60).min(1, "Choose the department."), priority: z.enum(["High", "Normal", "Low"]).optional(), assigned_name: opt(txt(150)) }).strict(),
    patch: z.object({ status: z.enum(["Open", "In progress", "Waiting on you", "Resolved"]), priority: z.enum(["High", "Normal", "Low"]), assigned_name: opt(txt(150)), department: txt(60), worked_by: z.enum(["In-house", "Vendor"]), resolution_note: opt(txt(300)), rating: z.number().int().min(1).max(5) }).partial().strict(),
  },
  "adm-enquiries": {
    table: "adm_enquiries",
    select: "id, code, child, class_sought, parent_name, mobile, source, counsellor, enquiry_date, status, dob, gender, email, notes, interest, next_followup, closed_reason, created_at, staff:counsellor(first_name, last_name)",
    order: ["enquiry_date", "created_at"],
    filters: ["status"],
    create: z.object({ child: txt(150).min(1, "Enter the child's name."), class_sought: txt(30).min(1), parent_name: txt(150).min(1, "Enter the parent's name."), mobile: opt(txt(30)), source: txt(40).min(1), counsellor: opt(z.string().uuid()), enquiry_date: date.optional(), dob: opt(date), gender: opt(z.enum(["Female", "Male", "Other"])), email: opt(txt(150)), notes: opt(txt(500)) }).strict(),
    patch: z.object({ status: z.enum(["New", "Follow-up", "Converted", "Closed"]) }).partial().strict(),
  },
  "adm-applications": {
    table: "adm_applications",
    select: "id, code, child, class_sought, parent_name, mobile, source, details, enquiry_id, applied_on, status, level, level_since, admission_no, created_at",
    order: ["applied_on", "created_at"],
    filters: ["status", "source"],
    create: z.object({
      child: txt(150).min(1, "Enter the student's full name."),
      class_sought: txt(30).min(1, "Select class or course."),
      parent_name: txt(150).min(1, "Enter the guardian's name."),
      mobile: opt(txt(30)),
      source: txt(40).min(1).default("Front office"),
      applied_on: date.optional(),
      details: z.record(z.string(), z.unknown()).refine((d) => aadhaarOk(d.aadhaar), "Aadhaar has 12 digits.").optional().transform(hideAadhaar),
      dob: opt(date),
      gender: opt(z.enum(["Female", "Male", "Other"])),
      email: opt(txt(200)),
      batch: opt(txt(60)),
      relation: opt(txt(40)),
      emergency_contact: opt(txt(30)),
    }).strict().transform(({ dob, gender, email, batch, relation, emergency_contact, details, ...rest }) => {
      const merged = { ...(details ?? {}), ...(dob ? { dob } : {}), ...(gender ? { gender } : {}), ...(email ? { email } : {}), ...(batch ? { batch } : {}), ...(relation ? { relation } : {}), ...(emergency_contact ? { emergency_contact } : {}) };
      return { ...rest, details: hideAadhaar(merged) };
    }),
    patch: z.object({ status: z.enum(["Under review", "Approved", "Fee paid", "Registered", "Allocated", "Returned", "Rejected", "Waitlisted"]) }).partial().strict(),
  },
  "adm-documents": {
    table: "adm_documents",
    select: "id, application_id, doc_type, file_name, status, created_at, app:application_id(code, child)",
    order: ["created_at"],
    filters: ["status"],
    create: z.object({ application_id: z.string().uuid(), doc_type: txt(60).min(1), file_name: opt(txt(150)) }).strict(),
    patch: z.object({ status: z.enum(["Pending review", "Verified", "Returned"]) }).partial().strict(),
  },
  "adm-tests": {
    table: "adm_tests",
    select: "id, name, subjects, max_marks, test_date, test_time, venue, status, created_at",
    order: ["test_date", "created_at"],
    filters: ["status"],
    create: z.object({ name: txt(120).min(2), subjects: txt(200).min(2, "List the subjects, like English, Maths."), max_marks: z.number().int().min(1).max(1000), test_date: date, test_time: opt(time), venue: opt(txt(80)), status: z.enum(["Draft", "Scheduled", "Completed"]).optional() }).strict(),
    patch: z.object({ status: z.enum(["Draft", "Scheduled", "Completed"]), test_date: date, test_time: opt(time), venue: opt(txt(80)) }).partial().strict(),
  },
  "adm-panels": {
    table: "adm_panels",
    select: "id, name, for_classes, members, status, created_at",
    order: ["name"],
    filters: [],
    create: z.object({ name: txt(60).min(1), for_classes: txt(300).min(1, "Choose the classes."), members: txt(1000).min(1, "Choose the members.") }).strict(),
    patch: z.object({ status: z.enum(["Active", "Inactive"]), members: txt(1000).min(1) }).partial().strict(),
  },
  "adm-interviews": {
    table: "adm_interviews",
    select: "id, application_id, panel_name, interview_date, interview_time, status, created_at, app:application_id(code, child, class_sought, parent_name)",
    order: ["interview_date", "interview_time"],
    filters: ["status"],
    create: z.object({ application_id: z.string().uuid(), panel_name: txt(120).min(1), interview_date: date, interview_time: opt(time) }).strict(),
    patch: z.object({ status: z.enum(["Scheduled", "Completed", "Rescheduled"]), interview_date: date, interview_time: opt(time) }).partial().strict(),
  },
  "adm-fee-payments": {
    table: "adm_fee_payments",
    select: "id, application_id, code, admission_fee, caution, mode, paid_on, status, created_at, app:application_id(code, child, class_sought)",
    order: ["paid_on", "created_at"],
    filters: [],
    create: z.object({}).strict(),
    patch: z.object({}).strict(),
  },
};

const reg = (name: string): Reg => {
  const r = REGISTERS[name];
  if (!r) throw new HttpError(404, "Unknown register.");
  return r;
};

const staffName = (s: unknown) => { const v = Array.isArray(s) ? s[0] : s; const o = v as { first_name?: string; last_name?: string } | null; return o ? `${o.first_name ?? ""} ${o.last_name ?? ""}`.trim() : null; };
/** An application as it leaves the server. */
const appRow = <T>(row: T): T => { const r = row as { details?: Record<string, unknown> | null } | null; return r?.details ? ({ ...r, details: hideAadhaar(r.details) } as T) : row; };
const shape = (name: string, row: Record<string, unknown>) => {
  let out = name === "adm-applications" ? appRow(row) : row;
  if ("staff" in out) out = { ...out, assigned_name: staffName(out.staff), staff: undefined };
  if (name === "tickets") { const { bill_path, ...rest } = out as Record<string, unknown>; out = { ...rest, has_bill: !!bill_path }; }
  if ("app" in out) { const a = Array.isArray(out.app) ? out.app[0] : out.app; out = { ...out, app: a ?? null }; }
  return out;
};

export async function list(inst: string, name: string, query: Record<string, string | undefined>) {
  const r = reg(name);
  let q = supabaseAdmin.from(r.table).select(r.select).eq("institution_id", inst);
  for (const f of r.filters) if (query[f]) q = q.eq(f, query[f]);
  for (const o of r.order) q = q.order(o, { ascending: false, nullsFirst: false });
  const rows = check(await q.limit(2000)) as unknown as Record<string, unknown>[];
  const out = rows.map((x) => shape(name, x));
  if (name === "tickets") await addPhones(inst, out);
  if (name === "gate-passes") await followGate(inst, out);
  const term = (query.search ?? "").trim().toLowerCase();
  return { items: term ? out.filter((x) => JSON.stringify(Object.values(x)).toLowerCase().includes(term)) : out };
}

export async function create(inst: string, name: string, body: unknown, actor?: string) {
  if (name === "gate-passes" && (body as { kind?: string } | null)?.kind === "Student") return createStudentPass(inst, body, actor);
  const r = reg(name);
  const input = r.create.parse(body) as Record<string, unknown>;
  for (const k of ["assigned_to", "counsellor"]) if (input[k]) await assertStaff(inst, String(input[k]));
  if (name === "visitors" && input.id_proof) input.id_proof = String(input.id_proof).replace(/(?<!\d)\d{4}[\s-]?\d{4}[\s-]?(\d{4})(?!\d)/g, "XXXX XXXX $1");
  const row = check(await supabaseAdmin.from(r.table).insert({ ...clean(input), ...(name === "complaints" ? { details: String(input.details ?? "") } : {}), institution_id: inst, created_by: actor ?? null }).select(r.select).single()) as unknown as Record<string, unknown>;
  return shape(name, row);
}

export async function patch(inst: string, name: string, id: string, body: unknown, actor?: string) {
  const r = reg(name);
  const input = clean(r.patch.parse(body) as Record<string, unknown>);
  if (!Object.keys(input).length) throw new HttpError(400, "Nothing to change.");
  const now = new Date().toISOString();
  if (name === "complaints" && input.status) input.resolved_at = input.status === "Resolved" ? now : null;
  if (name === "tickets" && input.status === "Resolved") {
    const cur = check(await supabaseAdmin.from("hd_tickets").select("worked_by, bill_path").eq("id", id).eq("institution_id", inst).maybeSingle()) as { worked_by: string | null; bill_path: string | null } | null;
    if (!cur) throw new HttpError(404, "Record not found.");
    const by = (input.worked_by as string | undefined) ?? cur.worked_by;
    if (!by) throw new HttpError(400, "Say who fixed it: in-house or a vendor.");
    if (by === "Vendor" && !cur.bill_path) throw new HttpError(400, "Upload the vendor's bill before resolving.");
  }
  if (name === "gate-passes" && input.status) {
    const cur = check(await supabaseAdmin.from("fo_gate_passes").select("status").eq("id", id).eq("institution_id", inst).maybeSingle()) as { status: string } | null;
    if (cur?.status === "Awaiting parent" && input.status !== "Rejected") throw new HttpError(409, "Waiting for the parent to approve or reject this pass.");
  }
  if (name === "tickets" && input.status) {
    input.resolved_at = input.status === "Resolved" ? now : null;
    if (input.status === "In progress" || input.status === "Waiting on you") {
      const cur = check(await supabaseAdmin.from("hd_tickets").select("first_reply_at").eq("id", id).eq("institution_id", inst).maybeSingle()) as { first_reply_at: string | null } | null;
      if (cur && !cur.first_reply_at) input.first_reply_at = now;
    }
  }
  if (name === "gate-passes" && input.status) {
    input.decided_by = actor ?? null;
    if ((input.status === "Left" || input.status === "Out") && !input.out_time) input.out_time = new Date().toTimeString().slice(0, 5);
  }
  const row = check(await supabaseAdmin.from(r.table).update(input).eq("id", id).eq("institution_id", inst).select(r.select).maybeSingle()) as unknown as Record<string, unknown> | null;
  if (!row) throw new HttpError(404, "Record not found.");
  return shape(name, row);
}

/** Logs a follow-up on an enquiry: the note is kept, the next date is set and the enquiry is marked Follow-up. */
export async function logFollowup(inst: string, id: string, body: unknown, actor?: string) {
  const input = z.object({ note: txt(500).min(2, "Write what was said."), next_followup: opt(date) }).strict().parse(body);
  const enquiry = check(await supabaseAdmin.from("fo_enquiries").select("id, status").eq("id", id).eq("institution_id", inst).maybeSingle()) as { status: string } | null;
  if (!enquiry) throw new HttpError(404, "Enquiry not found.");
  check(await supabaseAdmin.from("fo_enquiry_followups").insert({ enquiry_id: id, note: input.note, next_followup: input.next_followup || null, logged_by: actor ?? null }).select("id"));
  const next = enquiry.status === "Converted" || enquiry.status === "Closed" ? {} : { status: "Follow-up" };
  return patchRaw(inst, id, { ...next, next_followup: input.next_followup || null });
}

async function patchRaw(inst: string, id: string, update: Record<string, unknown>) {
  const r = REGISTERS.enquiries;
  const row = check(await supabaseAdmin.from(r.table).update(update).eq("id", id).eq("institution_id", inst).select(r.select).single()) as unknown as Record<string, unknown>;
  return shape("enquiries", row);
}

export async function followups(inst: string, id: string) {
  const own = check(await supabaseAdmin.from("fo_enquiries").select("id").eq("id", id).eq("institution_id", inst).maybeSingle());
  if (!own) throw new HttpError(404, "Enquiry not found.");
  return check(await supabaseAdmin.from("fo_enquiry_followups").select("id, note, next_followup, created_at, staff:logged_by(first_name, last_name)").eq("enquiry_id", id).order("created_at", { ascending: false })) as unknown as Record<string, unknown>[];
}

async function assertStaff(inst: string, profileId: string) {
  const ok = check(await supabaseAdmin.from("user_profiles").select("id").eq("id", profileId).eq("institution_id", inst).maybeSingle());
  if (!ok) throw new HttpError(400, "Choose someone from this school.");
}

/** A ticket shows the number its raiser gave; failing that, the one on their staff or user record. */
async function addPhones(inst: string, rows: Record<string, unknown>[]) {
  const ids = [...new Set(rows.filter((r) => !r.raised_by_phone && r.created_by).map((r) => String(r.created_by)))];
  const phones = new Map<string, string>();
  if (ids.length) {
    const [staff, users] = await Promise.all([
      supabaseAdmin.from("hr_staff").select("profile_id, mobile").eq("institution_id", inst).in("profile_id", ids),
      supabaseAdmin.from("user_profiles").select("id, phone").eq("institution_id", inst).in("id", ids),
    ]);
    for (const u of (check(users) ?? []) as { id: string; phone: string | null }[]) if (u.phone) phones.set(u.id, u.phone);
    for (const t of (check(staff) ?? []) as { profile_id: string; mobile: string | null }[]) if (t.mobile) phones.set(t.profile_id, t.mobile);
  }
  for (const r of rows) { r.phone = r.raised_by_phone || phones.get(String(r.created_by)) || null; delete r.created_by; }
}

/** The people an enquiry can be assigned to. */
export async function staffChoices(inst: string) {
  const rows = check(await supabaseAdmin.from("user_profiles").select("id, first_name, last_name, roles:role_id(name, display_name)").eq("institution_id", inst).order("first_name").limit(500)) as unknown as { id: string; first_name: string; last_name: string; roles: { name: string; display_name: string } | { name: string; display_name: string }[] | null }[];
  const hr = (check(await supabaseAdmin.from("hr_staff").select("profile_id, department, mobile").eq("institution_id", inst).limit(2000)) ?? []) as { profile_id: string; department: string; mobile: string | null }[];
  const byId = new Map(hr.map((h) => [h.profile_id, h]));
  return rows.map((p) => ({ id: p.id, name: `${p.first_name} ${p.last_name}`.trim(), role: (Array.isArray(p.roles) ? p.roles[0] : p.roles)?.display_name ?? "", kind: (Array.isArray(p.roles) ? p.roles[0] : p.roles)?.name ?? "", department: byId.get(p.id)?.department ?? "", mobile: byId.get(p.id)?.mobile ?? "" })).filter((p) => !["Parent", "Student"].includes(p.kind));
}

/** Turns an admission enquiry into an application and marks the enquiry Converted. */
export async function convertEnquiry(inst: string, id: string, actor?: string) {
  const e = check(await supabaseAdmin.from("adm_enquiries").select("id, child, class_sought, parent_name, mobile, source, status, dob, gender, email, notes").eq("id", id).eq("institution_id", inst).maybeSingle()) as { child: string; class_sought: string; parent_name: string; mobile: string | null; source: string; status: string; dob: string | null; gender: string | null; email: string | null; notes: string | null } | null;
  if (!e) throw new HttpError(404, "Enquiry not found.");
  if (e.status === "Converted") throw new HttpError(409, "That enquiry was already converted.");
  // what the enquiry already knows goes into the application, so the family is not asked again
  const details = Object.fromEntries(Object.entries({ dob: e.dob, gender: e.gender, email: e.email, notes: e.notes }).filter(([, v]) => v));
  const app = check(await supabaseAdmin.from("adm_applications").insert({ institution_id: inst, child: e.child, class_sought: e.class_sought, parent_name: e.parent_name, mobile: e.mobile, source: e.source, details, enquiry_id: id, created_by: actor ?? null }).select(REGISTERS["adm-applications"].select).single()) as unknown as Record<string, unknown>;
  check(await supabaseAdmin.from("adm_enquiries").update({ status: "Converted" }).eq("id", id).eq("institution_id", inst).select("id"));
  return appRow(app);
}

// ═════════════ help desk categories and reply times ═════════════
const CATEGORY_DEFAULTS: [string, "Parents" | "Staff", string, number][] = [
  ["Fees and payments", "Parents", "Accounts office", 24], ["Transport", "Parents", "Transport office", 24], ["Academics and homework", "Parents", "Class teacher", 48],
  ["Portal login and app", "Parents", "IT support", 8], ["Certificates and documents", "Parents", "Front office", 48], ["Hostel and mess", "Parents", "Hostel office", 24],
  ["Admissions", "Parents", "Admissions office", 48], ["Other", "Parents", "Front office", 72],
  ["IT and devices", "Staff", "IT support", 8], ["Maintenance and repairs", "Staff", "Estate team", 48], ["Classroom supplies", "Staff", "Estate team", 48],
  ["HR and payroll", "Staff", "HR office", 48], ["Portal access", "Staff", "IT support", 8], ["Leave and attendance", "Staff", "HR office", 24], ["Other staff requests", "Staff", "Front office", 72],
];

export async function categories(inst: string) {
  const cols = "name, raised_by, handled_by, reply_hours, sort_order";
  let rows = check(await supabaseAdmin.from("hd_categories").select(cols).eq("institution_id", inst).order("sort_order")) as { name: string; raised_by: string; handled_by: string; reply_hours: number; sort_order: number }[];
  if (!rows.length) {
    rows = check(await supabaseAdmin.from("hd_categories").upsert(CATEGORY_DEFAULTS.map(([name, raised_by, handled_by, reply_hours], i) => ({ institution_id: inst, name, raised_by, handled_by, reply_hours, sort_order: i + 1 })), { onConflict: "institution_id,name" }).select(cols)) as typeof rows;
    rows.sort((a, b) => a.sort_order - b.sort_order);
  }
  return rows;
}

export async function setReplyHours(inst: string, name: string, body: unknown) {
  const { reply_hours } = z.object({ reply_hours: z.number().int().min(1).max(720) }).strict().parse(body);
  const row = check(await supabaseAdmin.from("hd_categories").update({ reply_hours }).eq("institution_id", inst).eq("name", name).select("name, reply_hours").maybeSingle());
  if (!row) throw new HttpError(404, "Category not found.");
  return row;
}

// ═════════════ admission processing ═════════════
const FEE_DEFAULTS: [string, number, number, number][] = [["Nursery – UKG", 25000, 10000, 750], ["Class 1 – 5", 25000, 10000, 1000], ["Class 6 – 10", 25000, 10000, 1000], ["Class 11", 25000, 10000, 1500]];
const LEVEL_DEFAULTS: [number, string, string, number, string][] = [[1, "Document verifier", "Admissions counsellor on duty", 24, "Admissions head"], [2, "Admissions head", "Admissions head", 48, "Vice principal"], [3, "Principal", "Principal", 48, "Chairman"]];

export async function feeSetup(inst: string) {
  let rows = check(await supabaseAdmin.from("adm_fee_setup").select("class_group, admission_fee, caution, form_fee, sort_order").eq("institution_id", inst).order("sort_order")) as { class_group: string; admission_fee: number; caution: number; form_fee: number; sort_order: number }[];
  if (!rows.length) rows = check(await supabaseAdmin.from("adm_fee_setup").upsert(FEE_DEFAULTS.map(([class_group, admission_fee, caution, form_fee], i) => ({ institution_id: inst, class_group, admission_fee, caution, form_fee, sort_order: i + 1 })), { onConflict: "institution_id,class_group" }).select("class_group, admission_fee, caution, form_fee, sort_order")) as typeof rows;
  const set = check(await supabaseAdmin.from("adm_fee_settings").select("*").eq("institution_id", inst).maybeSingle()) as { pay_within_days: number; online_payment: boolean; desk_collects?: boolean } | null;
  return { rows: rows.sort((a, b) => a.sort_order - b.sort_order), pay_within_days: set?.pay_within_days ?? 7, online_payment: set?.online_payment ?? true, desk_collects: set?.desk_collects ?? true };
}

export async function saveFeeSetup(inst: string, body: unknown) {
  const input = z.object({ rows: z.array(z.object({ class_group: txt(40), admission_fee: z.number().int().min(0).max(10_000_000), caution: z.number().int().min(0).max(10_000_000), form_fee: z.number().int().min(0).max(1_000_000) })).min(1).max(20), pay_within_days: z.number().int().min(1).max(90), online_payment: z.boolean(), desk_collects: z.boolean().optional() }).strict().parse(body);
  for (const [i, r] of input.rows.entries()) check(await supabaseAdmin.from("adm_fee_setup").upsert({ institution_id: inst, ...r, sort_order: i + 1 }, { onConflict: "institution_id,class_group" }).select("class_group"));
  check(await supabaseAdmin.from("adm_fee_settings").upsert({ institution_id: inst, pay_within_days: input.pay_within_days, online_payment: input.online_payment, ...(input.desk_collects === undefined ? {} : { desk_collects: input.desk_collects }) }, { onConflict: "institution_id" }).select("institution_id"));
  return feeSetup(inst);
}

const CLASS_ORDER = ["Nursery", "LKG", "UKG", ...Array.from({ length: 12 }, (_, i) => "Class " + (i + 1))];
const groupOf = (cls: string) => { const i = CLASS_ORDER.indexOf(cls.split(" ").slice(0, 2).join(" ").replace(/^(Class \d+).*$/, "$1")); return i < 0 ? 1 : i <= 2 ? 0 : i <= 7 ? 1 : i <= 12 ? 2 : 3; };

/** An application can pay its admission fee once the Principal has approved it, before or after registration. */
export const FEE_STAGES = ["Approved", "Registered", "Allocated"];

/**
 * Takes the admission fee: the amounts come from the fee setup. An approved application becomes Fee paid; one already
 * registered keeps its stage. `desk` is the admission desk, which the school can stop from collecting; the accounts
 * office and the family's online payment are never stopped.
 */
export async function collectAdmissionFee(inst: string, body: unknown, actor?: string, desk = false) {
  const { application_id, mode } = z.object({ application_id: z.string().uuid(), mode: z.enum(["UPI", "Card", "Cash", "Cheque", "Net banking"]) }).strict().parse(body);
  const app = check(await supabaseAdmin.from("adm_applications").select("id, class_sought, status").eq("id", application_id).eq("institution_id", inst).maybeSingle()) as { class_sought: string; status: string } | null;
  if (!app) throw new HttpError(404, "Application not found.");
  if (!FEE_STAGES.includes(app.status)) throw new HttpError(400, "The admission fee is taken once the application is approved.");
  const setup = await feeSetup(inst);
  if (desk && !setup.desk_collects) throw new HttpError(403, "The accounts office collects the admission fee at this school.");
  const before = check(await supabaseAdmin.from("adm_fee_payments").select("id").eq("institution_id", inst).eq("application_id", application_id).limit(1)) as unknown[];
  if (before.length) throw new HttpError(409, "The admission fee for this application is already paid.");
  const fee = setup.rows[Math.min(groupOf(app.class_sought), setup.rows.length - 1)];
  const pay = check(await supabaseAdmin.from("adm_fee_payments").insert({ institution_id: inst, application_id, admission_fee: fee.admission_fee, caution: fee.caution, mode, created_by: actor ?? null }).select(REGISTERS["adm-fee-payments"].select).single()) as unknown as Record<string, unknown>;
  if (app.status === "Approved") check(await supabaseAdmin.from("adm_applications").update({ status: "Fee paid" }).eq("id", application_id).eq("institution_id", inst).select("id"));
  return shape("fee", pay);
}

/** Approved applications that have not paid yet, with the amount due, and the payments taken so far. */
export async function admissionFeeDesk(inst: string) {
  const [apps, paid, setup] = await Promise.all([
    supabaseAdmin.from("adm_applications").select("id, code, child, class_sought, parent_name, mobile, status, admission_no").eq("institution_id", inst).in("status", FEE_STAGES).order("code").limit(5000),
    supabaseAdmin.from("adm_fee_payments").select("id, application_id, admission_fee, caution, mode, paid_on, app:application_id(code, child, class_sought)").eq("institution_id", inst).order("paid_on", { ascending: false }).limit(5000),
    feeSetup(inst),
  ]);
  const payments = check(paid) as unknown as { id: string; application_id: string; admission_fee: number; caution: number; mode: string; paid_on: string; app: unknown }[];
  const done = new Set(payments.map((p) => p.application_id));
  const due = (check(apps) as { id: string; code: string; child: string; class_sought: string; parent_name: string; mobile: string | null; status: string; admission_no: string | null }[])
    .filter((a) => !done.has(a.id))
    .map((a) => { const fee = setup.rows[Math.min(groupOf(a.class_sought), setup.rows.length - 1)]; return { ...a, admission_fee: fee?.admission_fee ?? 0, caution: fee?.caution ?? 0, total: (fee?.admission_fee ?? 0) + (fee?.caution ?? 0) }; });
  return { due, payments, desk_collects: setup.desk_collects };
}

/** Gives an approved application its admission number, like TIR/2027/1001, and marks it Registered. */
export async function generateAdmissionNumber(inst: string, id: string) {
  const app = check(await supabaseAdmin.from("adm_applications").select("id, status, admission_no").eq("id", id).eq("institution_id", inst).maybeSingle()) as { status: string; admission_no: string | null } | null;
  if (!app) throw new HttpError(404, "Application not found.");
  if (app.admission_no) throw new HttpError(409, "It already has an admission number.");
  if (app.status !== "Approved" && app.status !== "Fee paid") throw new HttpError(400, "The Principal has not approved this application yet.");
  const school = check(await supabaseAdmin.from("institutions").select("code").eq("id", inst).maybeSingle()) as { code: string } | null;
  const used = check(await supabaseAdmin.from("adm_applications").select("admission_no").eq("institution_id", inst).not("admission_no", "is", null)) as { admission_no: string }[];
  const next = Math.max(1000, ...used.map((u) => Number(u.admission_no.split("/").pop()) || 0)) + 1;
  const no = `${(school?.code ?? "ADM").slice(0, 6)}/${new Date().getFullYear() + 1}/${next}`;
  return appRow(check(await supabaseAdmin.from("adm_applications").update({ admission_no: no, status: "Registered" }).eq("id", id).eq("institution_id", inst).select(REGISTERS["adm-applications"].select).single()));
}

export async function approvalLevels(inst: string) {
  let rows = check(await supabaseAdmin.from("adm_approval_levels").select("level, role, person, hours, escalate_to").eq("institution_id", inst).order("level")) as { level: number; role: string; person: string; hours: number; escalate_to: string }[];
  if (!rows.length) rows = check(await supabaseAdmin.from("adm_approval_levels").upsert(LEVEL_DEFAULTS.map(([level, role, person, hours, escalate_to]) => ({ institution_id: inst, level, role, person, hours, escalate_to })), { onConflict: "institution_id,level" }).select("level, role, person, hours, escalate_to")) as typeof rows;
  return rows.sort((a, b) => a.level - b.level);
}

/** Moves an application along the approval chain. The Principal's approval makes the offer (status Approved). */
const LEVEL_ROLES: Record<number, string[]> = { 1: ["Principal", "VicePrincipal", "AdmissionsHead", "Registrar", "Receptionist"], 2: ["Principal", "VicePrincipal", "AdmissionsHead", "Registrar"], 3: ["Principal"] };

/** Who may decide at each level of the approval chain: only the Principal can approve an admission, at any level. `role` is the signed-in user's role; leave it out only for trusted server code. */
export async function advance(inst: string, id: string, body: unknown, role?: string) {
  const { action } = z.object({ action: z.enum(["approve", "send-back", "waitlist", "reject", "correct"]) }).strict().parse(body);
  const app = check(await supabaseAdmin.from("adm_applications").select("id, status, level").eq("id", id).eq("institution_id", inst).maybeSingle()) as { status: string; level: number } | null;
  if (!app) throw new HttpError(404, "Application not found.");
  if (role && role !== "SuperAdmin" && action !== "correct" && app.status === "Under review" && !LEVEL_ROLES[app.level]?.includes(role)) throw new HttpError(403, `Level ${app.level} of the approval chain is not yours to decide.`);
  const now = new Date().toISOString();
  let update: Record<string, unknown>;
  if (action === "correct") { if (app.status !== "Returned") throw new HttpError(400, "Only a returned application can be marked corrected."); update = { status: "Under review", level: 1, level_since: now }; }
  else {
    if (app.status !== "Under review") throw new HttpError(400, "That application is not waiting for a decision.");
    update = action === "approve" ? (app.level >= 3 || role === "Principal" ? { status: "Approved" } : { level: app.level + 1, level_since: now }) : action === "send-back" ? { status: "Returned" } : action === "waitlist" ? { status: "Waitlisted" } : { status: "Rejected" };
  }
  const row = check(await supabaseAdmin.from("adm_applications").update(update).eq("id", id).eq("institution_id", inst).select(REGISTERS["adm-applications"].select).single());
  if (update.status === "Approved") await createOffer(inst, id);
  return appRow(row);
}

/** Who teaches each class: its class teachers and subject teachers. For choosing interview panel members. */
export async function classTeachers(inst: string) {
  type Person = { id: string; first_name: string; last_name: string };
  const [grades, sections, subjects, staff] = await Promise.all([
    supabaseAdmin.from("grades").select("id, name").eq("institution_id", inst),
    supabaseAdmin.from("sections").select("id, grade_id, class_teacher_id").eq("institution_id", inst).limit(5000),
    supabaseAdmin.from("teacher_subjects").select("teacher_id, section_id").eq("institution_id", inst).limit(20000),
    supabaseAdmin.from("user_profiles").select("id, first_name, last_name, roles:role_id!inner(name)").eq("institution_id", inst).eq("roles.name", "Teacher").order("first_name").limit(5000),
  ]);
  const people = (check(staff) as unknown as Person[]).map((p) => ({ id: p.id, name: `${p.first_name} ${p.last_name}`.replace(/ -$/, "").trim() }));
  const secs = check(sections) as { id: string; grade_id: string; class_teacher_id: string | null }[];
  const taught = check(subjects) as { teacher_id: string; section_id: string | null }[];
  const classes = (check(grades) as { id: string; name: string }[]).map((g) => {
    const mine = secs.filter((s) => s.grade_id === g.id);
    const ids = new Set([...mine.map((s) => s.class_teacher_id), ...taught.filter((t) => mine.some((s) => s.id === t.section_id)).map((t) => t.teacher_id)]);
    return { name: g.name, teachers: people.filter((p) => ids.has(p.id)) };
  });
  return { classes, teachers: people };
}

// ═════════════ entrance marks ═════════════
export async function testMarks(inst: string, testId: string) {
  const test = check(await supabaseAdmin.from("adm_tests").select("id, name, subjects, max_marks").eq("id", testId).eq("institution_id", inst).maybeSingle()) as { id: string; name: string; subjects: string; max_marks: number } | null;
  if (!test) throw new HttpError(404, "Test not found.");
  const [apps, marks] = await Promise.all([
    supabaseAdmin.from("adm_applications").select("id, code, child, class_sought").eq("institution_id", inst).in("status", ["Under review", "Approved", "Waitlisted"]).order("code").limit(300),
    supabaseAdmin.from("adm_test_marks").select("application_id, marks").eq("test_id", testId),
  ]);
  const byApp = new Map(((marks.data ?? []) as { application_id: string; marks: Record<string, number> }[]).map((m) => [m.application_id, m.marks]));
  return { test: { ...test, subject_list: test.subjects.split(",").map((x) => x.trim()).filter(Boolean) }, rows: ((apps.data ?? []) as { id: string; code: string; child: string; class_sought: string }[]).map((a) => ({ ...a, marks: byApp.get(a.id) ?? {} })) };
}

export async function saveMarks(inst: string, testId: string, body: unknown) {
  const { rows } = z.object({ rows: z.array(z.object({ application_id: z.string().uuid(), marks: z.record(z.string(), z.number().min(0).max(1000)) })).max(300) }).strict().parse(body);
  const t = await testMarks(inst, testId);
  const per = t.test.subject_list.length ? t.test.max_marks / t.test.subject_list.length : t.test.max_marks;
  const ids = new Set(t.rows.map((r) => r.id));
  for (const r of rows) {
    if (!ids.has(r.application_id)) throw new HttpError(400, "One of those applicants is not from this school.");
    for (const [subject, v] of Object.entries(r.marks)) if (v > per) throw new HttpError(400, `${subject} marks cannot be more than ${per}.`);
  }
  if (rows.length) check(await supabaseAdmin.from("adm_test_marks").upsert(rows.map((r) => ({ test_id: testId, application_id: r.application_id, marks: r.marks, updated_at: new Date().toISOString() })), { onConflict: "test_id,application_id" }).select("test_id"));
  return testMarks(inst, testId);
}

// ═════════════ class allocation ═════════════
/**
 * The last admission step: puts a registered child in a class and section with a roll number and creates the student record
 * (profile, enrolment and the parent as guardian). Parent and student logins are not created here.
 */
export async function allocate(inst: string, id: string, body: unknown) {
  const input = z.object({ academic_year_id: z.string().uuid(), grade_id: z.string().uuid(), section_id: z.string().uuid(), roll_no: txt(30).min(1, "Give a roll number.") }).strict().parse(body);
  const app = check(await supabaseAdmin.from("adm_applications").select("id, child, parent_name, mobile, status, admission_no, details, applied_on").eq("id", id).eq("institution_id", inst).maybeSingle()) as { child: string; parent_name: string; mobile: string | null; status: string; admission_no: string | null; details: Record<string, string>; applied_on: string } | null;
  if (!app) throw new HttpError(404, "Application not found.");
  if (app.status !== "Registered" || !app.admission_no) throw new HttpError(400, "Give the child an admission number first.");
  const dob = app.details?.dob;
  if (!dob) throw new HttpError(400, "The application has no date of birth. Add it to the application first.");
  const sec = check(await supabaseAdmin.from("sections").select("id, name, capacity").eq("id", input.section_id).eq("institution_id", inst).eq("grade_id", input.grade_id).eq("academic_year_id", input.academic_year_id).maybeSingle()) as { name: string; capacity: number } | null;
  if (!sec) throw new HttpError(400, "That section does not belong to the chosen class and year.");
  const seated = (await supabaseAdmin.from("student_enrollments").select("id", { count: "exact", head: true }).eq("institution_id", inst).eq("academic_year_id", input.academic_year_id).eq("section_id", input.section_id)).count ?? 0;
  if (seated >= sec.capacity) throw new HttpError(409, `Section ${sec.name} is full (${sec.capacity} seats). Choose another section.`);
  const taken = check(await supabaseAdmin.from("student_enrollments").select("id").eq("institution_id", inst).eq("academic_year_id", input.academic_year_id).eq("section_id", input.section_id).eq("roll_no", input.roll_no).limit(1)) as unknown[];
  if (taken.length) throw new HttpError(409, "That roll number is already used in the section.");
  const gender = /^m/i.test(app.details?.gender ?? "") ? "Male" : /^f/i.test(app.details?.gender ?? "") ? "Female" : "Other";
  const [first, ...rest] = app.child.trim().split(/\s+/);
  const student = check(await supabaseAdmin.from("students").insert({ institution_id: inst, registration_no: app.admission_no, roll_no: input.roll_no, first_name: first, last_name: rest.join(" ") || "-", gender, date_of_birth: dob, status: "Enrolled" }).select("id").single()) as { id: string };
  try {
    check(await supabaseAdmin.from("student_enrollments").insert({ institution_id: inst, student_id: student.id, academic_year_id: input.academic_year_id, grade_id: input.grade_id, section_id: input.section_id, roll_no: input.roll_no }).select("id"));
    check(await supabaseAdmin.from("student_profiles").insert({ student_id: student.id, date_of_birth: dob, gender, blood_group: app.details?.blood_group || null, permanent_address: app.details?.address || null, previous_school: app.details?.previous_school?.slice(0, 150) || null }).select("id"));
    const g = check(await supabaseAdmin.from("guardians").insert({ institution_id: inst, full_name: app.parent_name, phone: app.mobile ?? "-", email: app.details?.email || null, occupation: app.details?.occupation || null }).select("id").single()) as { id: string };
    check(await supabaseAdmin.from("student_guardians").insert({ student_id: student.id, guardian_id: g.id, relation: app.details?.relation || "Parent", is_primary_contact: true }).select("student_id"));
  } catch (err) {
    await supabaseAdmin.from("students").delete().eq("id", student.id).eq("institution_id", inst);
    throw err;
  }
  return appRow(check(await supabaseAdmin.from("adm_applications").update({ status: "Allocated" }).eq("id", id).eq("institution_id", inst).select(REGISTERS["adm-applications"].select).single()));
}

/** The application form fee for a class, from the Admission Fee Setup. */
export async function formFee(inst: string, cls: string) {
  const fees = (await feeSetup(inst)).rows;
  return fees[Math.min(groupOf(cls), fees.length - 1)]?.form_fee ?? 0;
}

/** The admission fee, caution deposit and form fee for a class, from the Admission Fee Setup. */
export async function admissionFees(inst: string, cls: string) {
  const fees = (await feeSetup(inst)).rows;
  return fees[Math.min(groupOf(cls), fees.length - 1)];
}

// ═════════════ help desk: the bill for work a vendor did ═════════════
const BILLS = "ticket-bills";
export async function uploadTicketBill(inst: string, id: string, fileName: string, mime: string, data: Buffer) {
  const t = check(await supabaseAdmin.from("hd_tickets").select("id, bill_path").eq("id", id).eq("institution_id", inst).maybeSingle()) as { id: string; bill_path: string | null } | null;
  if (!t) throw new HttpError(404, "Ticket not found.");
  const path = await storePrivateFile(BILLS, `${inst}/${id}`, mime, data);
  check(await supabaseAdmin.from("hd_tickets").update({ bill_path: path, bill_name: fileName.slice(0, 100) }).eq("id", id).eq("institution_id", inst).select("id"));
  return { ok: true };
}
export async function ticketBillLink(inst: string, id: string) {
  const t = check(await supabaseAdmin.from("hd_tickets").select("bill_path").eq("id", id).eq("institution_id", inst).maybeSingle()) as { bill_path: string | null } | null;
  if (!t?.bill_path) throw new HttpError(404, "No bill was uploaded.");
  return privateLink(BILLS, t.bill_path);
}

// ═════════════ student gate passes ═════════════
const GATE_KINDS = ["Early leave", "Short leave", "Hostel leave"] as const;
const studentPass = z.object({
  kind: z.literal("Student"), student_id: z.string().uuid("Choose the student."), pass_kind: z.enum(GATE_KINDS), reason: txt(300).min(2, "Give a reason."),
  out_time: time, in_time: opt(time), picked_up_by: opt(txt(150)), pass_date: date.optional(),
}).strict();

/** The pupils a pass can be raised for, with their class, section and admission number, and who lives in the hostel. */
export async function studentChoices(inst: string) {
  const [r, hostel] = await Promise.all([roster(inst), supabaseAdmin.from("hostel_allocations").select("student_id").eq("institution_id", inst).neq("status", "Vacated").limit(5000)]);
  const resident = new Set(((hostel.error ? [] : hostel.data) ?? []).map((x) => (x as { student_id: string }).student_id));
  return r.items.map((s) => ({ id: s.id, name: s.name, class_name: s.class_name, section: s.section, admission_no: s.registration_no, roll_no: s.roll_no, gender: s.gender, status: s.status, hosteler: resident.has(s.id) }));
}

/** Everything a desk needs about one pupil once the admission number is typed: the class, and who to call. */
export async function studentSummary(inst: string, studentId: string) {
  const s = await rosterStudent(inst, studentId);
  if (!s) throw new HttpError(404, "That student is not enrolled this year.");
  const links = (check(await supabaseAdmin.from("student_guardians").select("relation, guardians:guardian_id!inner(institution_id, full_name, phone)").eq("student_id", studentId).eq("guardians.institution_id", inst).limit(10)) ?? []) as unknown as { relation: string; guardians: { full_name: string; phone: string } | { full_name: string; phone: string }[] }[];
  return {
    id: s.id, name: s.name, class_name: s.class_name, section: s.section, admission_no: s.registration_no, roll_no: s.roll_no, gender: s.gender, status: s.status,
    guardians: links.map((l) => { const g = Array.isArray(l.guardians) ? l.guardians[0] : l.guardians; return { relation: l.relation, name: g?.full_name ?? "", phone: g?.phone === "-" ? "" : g?.phone ?? "" }; }),
  };
}

async function createStudentPass(inst: string, body: unknown, actor?: string) {
  const i = studentPass.parse(body);
  const s = await rosterStudent(inst, i.student_id);
  if (!s) throw new HttpError(404, "That student is not enrolled this year.");
  const back = i.in_time || null;
  if (i.pass_kind !== "Early leave" && !back) throw new HttpError(400, "Enter the time the student will be back.");
  if (back && i.out_time && back <= i.out_time) throw new HttpError(400, "The time back must be after the time out.");
  if (i.pass_kind === "Hostel leave") {
    const live = await supabaseAdmin.from("hostel_allocations").select("id").eq("institution_id", inst).eq("student_id", i.student_id).neq("status", "Vacated").limit(1);
    if (live.error || !(live.data ?? []).length) throw new HttpError(400, "That student does not live in the hostel.");
  }
  const row = check(await supabaseAdmin.from("fo_gate_passes").insert({
    institution_id: inst, kind: "Student", student_id: i.student_id, person_name: s.name, class_dept: s.class_name, section: s.section, admission_no: s.registration_no, pass_kind: i.pass_kind,
    reason: i.reason, out_time: i.out_time, in_time: i.pass_kind === "Early leave" ? null : back, picked_up_by: i.picked_up_by || null, pass_date: i.pass_date ?? new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }), status: "Awaiting parent", created_by: actor ?? null,
  }).select(REGISTERS["gate-passes"].select).single()) as unknown as Record<string, unknown>;
  const when = i.in_time && i.pass_kind !== "Early leave" ? ` and back by ${i.in_time}` : "";
  await tellParents(inst, i.student_id, "Gate pass needs your answer", `The school asks to let ${s.name} leave at ${i.out_time}${when} (${i.pass_kind.toLowerCase()}: ${i.reason}). Open Requests, Gate Pass to approve or reject.`, actor ?? null);
  return shape("gate-passes", row);
}

/** A student pass the parent approved is also on the gate's own records; show where it stands there. */
async function followGate(inst: string, rows: Record<string, unknown>[]) {
  const ids = rows.map((r) => r.gate_pass_id).filter(Boolean) as string[];
  if (!ids.length) return;
  const res = await supabaseAdmin.from("gate_passes").select("id, status").eq("institution_id", inst).in("id", ids);
  const at = new Map(((res.error ? [] : res.data) ?? []).map((g) => [(g as { id: string }).id, (g as { status: string }).status]));
  for (const r of rows) { const s = at.get(String(r.gate_pass_id)); if (s && r.status !== "Rejected") r.status = s === "Cancelled" ? "Rejected" : s; }
}
