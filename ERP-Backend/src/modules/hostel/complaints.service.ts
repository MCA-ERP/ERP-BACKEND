import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { staffList } from "../school/attendance2.service";
import * as cam from "../school/campus.service";
import { CATEGORIES, HOURS, dueAt, isOverdue, need133, raisedAt, today } from "./hostel-rules";
import { SUBJECT, tellHostel, type Sender } from "./hostel-notify";
import { world } from "./rooms.service";

/** Hostel complaints, on the School Admin's own records: urgent ones are due in 12 hours, the others in 48. */
const uid = z.string().uuid("Invalid id.");
export interface Complaint { id: string; code: string; student_id: string | null; room_code: string; issue: string; assigned_to: string; status: string; raised_on: string; resolved_on: string | null; category: string; urgent: boolean; raised_at: string | null; due_at: string | null; resolution: string; guardian_id: string | null }
const COLS = "id, code, student_id, room_code, issue, assigned_to, status, raised_on, resolved_on, category, urgent, raised_at, due_at, resolution, guardian_id";
export async function allComplaints(inst: string) {
  await need133();
  return check(await supabaseAdmin.from("hostel_complaints").select(COLS).eq("institution_id", inst).order("raised_on", { ascending: false }).order("code", { ascending: false }).limit(3000)) as unknown as Complaint[];
}
/** The open ones first: not yet assigned newest first, then those being worked on; resolved ones last. */
export function inOrder<C extends { status: string; raised_on: string; raised_at: string | null }>(list: C[]) {
  const rank = (s: string) => (s === "Open" ? 0 : s === "Resolved" ? 2 : 1);
  return [...list].sort((a, b) => rank(a.status) - rank(b.status) || raisedAt(b).localeCompare(raisedAt(a)));
}
/** Those to act on first: overdue, then urgent, then the oldest. */
export function byUrgency<C extends { status: string; raised_on: string; raised_at: string | null; due_at: string | null; urgent: boolean }>(list: C[], now: Date = new Date()) {
  return list.filter((c) => c.status !== "Resolved").sort((a, b) => Number(isOverdue(b, now)) - Number(isOverdue(a, now)) || Number(b.urgent) - Number(a.urgent) || raisedAt(a).localeCompare(raisedAt(b)));
}
/** The Monday of this week. */
export const weekStart = (on: string) => { const d = new Date(`${on}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };

export async function complaints(inst: string) {
  const [list, w, staff] = await Promise.all([allComplaints(inst), world(inst), staffList(inst)]);
  const now = new Date(); const monday = weekStart(today());
  const guardians = [...new Set(list.flatMap((c) => (c.guardian_id ? [c.guardian_id] : [])))];
  const G = new Map(guardians.length ? (check(await supabaseAdmin.from("guardians").select("id, full_name").eq("institution_id", inst).in("id", guardians.slice(0, 1000))) as { id: string; full_name: string }[]).map((g) => [g.id, g.full_name]) : []);
  const items = inOrder(list).map((c) => {
    const k = c.student_id ? w.kids.get(c.student_id) : undefined;
    const bed = c.student_id ? w.bedOfStudent(c.student_id).bed : "";
    return { id: c.id, code: c.code, student_id: c.student_id ?? "", student: k?.name ?? "", bed: bed || c.room_code, issue: c.issue, category: c.category, urgent: c.urgent, assigned_to: c.assigned_to, status: c.status, raised_at: raisedAt(c), due_at: c.due_at ?? dueAt(raisedAt(c), c.urgent), resolved_on: c.resolved_on, resolution: c.resolution, parent: c.guardian_id ? G.get(c.guardian_id) ?? "Parent" : "", overdue: isOverdue(c, now) };
  });
  return {
    categories: [...CATEGORIES], hours: HOURS,
    students: w.s.allocs.map((a) => ({ id: a.student_id, name: w.kids.get(a.student_id)?.name ?? "", bed: w.place(a.bed_id).bed })).sort((a, b) => a.name.localeCompare(b.name)),
    staff: staff.map((s) => `${s.department} · ${s.name}`.slice(0, 80)),
    counts: { open: items.filter((i) => i.status === "Open").length, being_fixed: items.filter((i) => i.status === "Assigned" || i.status === "In progress").length, overdue: items.filter((i) => i.overdue).length, resolved_week: list.filter((c) => c.status === "Resolved" && (c.resolved_on ?? "") >= monday).length },
    items,
  };
}
export const newComplaint = z.object({ student_id: uid, category: z.enum(CATEGORIES), issue: z.string().trim().min(3, "Describe the problem.").max(160), urgent: z.boolean().default(false), assigned_to: z.string().trim().max(80).optional() }).strict();
export async function add(inst: string, input: unknown) {
  const i = newComplaint.parse(input); await need133();
  const made = (await cam.addComplaint(inst, { student_id: i.student_id, issue: i.issue, assigned_to: i.assigned_to })) as unknown as { id: string; code: string };
  const raised = new Date().toISOString();
  check(await supabaseAdmin.from("hostel_complaints").update({ category: i.category, urgent: i.urgent, raised_at: raised, due_at: dueAt(raised, i.urgent) }).eq("id", made.id).eq("institution_id", inst).select("id"));
  return made;
}
export async function act(inst: string, id: string, input: unknown, from: Sender) {
  const i = z.object({ action: z.enum(["assign", "start", "resolve"]), assigned_to: z.string().trim().min(2).max(80).optional(), resolution: z.string().trim().max(200).optional() }).strict().parse(input); await need133();
  const c = check(await supabaseAdmin.from("hostel_complaints").select("code, student_id, status, guardian_id").eq("id", uid.parse(id)).eq("institution_id", inst).maybeSingle()) as { code: string; student_id: string | null; status: string; guardian_id: string | null } | null;
  if (!c) throw new HttpError(404, "Complaint not found.");
  if (c.status === "Resolved") throw new HttpError(409, "That complaint is already resolved.");
  await cam.complaintAction(inst, id, { action: i.action, assigned_to: i.assigned_to });
  if (i.action === "resolve") {
    if (i.resolution) check(await supabaseAdmin.from("hostel_complaints").update({ resolution: i.resolution }).eq("id", id).eq("institution_id", inst).select("id"));
    // the parent who raised it hears that it is done
    if (c.guardian_id && c.student_id) await tellHostel(inst, c.student_id, SUBJECT.complaint, `Hostel complaint ${c.code} is resolved${i.resolution ? `: ${i.resolution}` : "."}`, from);
  }
  return { ok: true };
}
