import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import * as ho from "../school/hostel.service";
import { insertPass, passAction } from "../gate/gate-passes.service";
import { addDays, hostelRules, LEAVE_REQUEST, need133, nice, nowHm, outingRefusal, parseLeave, today } from "./hostel-rules";
import { studentName, SUBJECT, tellHostel, type Sender } from "./hostel-notify";
import { awayOrHome } from "./hostel-link";
import { one, world } from "./rooms.service";

/**
 * Outings and home leave. Every outing needs a parent's consent: a request from the parent app, or the
 * consent the warden records with the parent's name. With the school's visitor module the approval raises a gate pass,
 * and the gate marking it keeps this register up to date.
 */
const uid = z.string().uuid("Invalid id.");
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose the date.");
const hm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Choose the time.");
const MAX_LEAVE_DAYS = 60;

export interface Row { id: string; student_id: string; att_date: string; kind: string; out_time: string | null; in_time: string | null; reason: string; status: string; back_on: string | null; back_by: string; collector: string; consent_by: string; gate_pass_id: string | null; request_id: string | null }
const COLS = "id, student_id, att_date, kind, out_time, in_time, reason, status, back_on, back_by, collector, consent_by, gate_pass_id, request_id";
/** Whether someone still out should have been back by now. */
export function lateBack(r: { status: string; back_on: string | null; back_by: string }, on: string, at: string) {
  return r.status === "Out" && !!r.back_on && (r.back_on < on || (r.back_on === on && !!r.back_by && r.back_by < at));
}
export async function openOutings(inst: string) {
  await need133();
  return check(await supabaseAdmin.from("hostel_attendance").select(COLS).eq("institution_id", inst).in("status", ["Approved", "Out"]).order("att_date").limit(2000)) as unknown as Row[];
}

// ═════════════ outings and home leave ═════════════
interface Outing { student_id: string; kind: "Home leave" | "Outing"; from: string; out: string; back_on: string; back: string; reason: string; collector: string; consent_by: string; request_id: string | null }
/** Approves an outing: into the register and, with the visitor module, a gate pass the gate can mark. */
async function approve(inst: string, me: string, o: Outing, from: Sender) {
  const w = await world(inst);
  if (!w.byStudent.has(o.student_id)) throw new HttpError(404, "That student is not in the hostel.");
  if (o.from < today()) throw new HttpError(400, "Choose today or a later date.");
  if (o.back_on < o.from || (o.back_on === o.from && o.back <= o.out)) throw new HttpError(400, "The return must be after leaving.");
  if (o.back_on > addDays(o.from, MAX_LEAVE_DAYS)) throw new HttpError(400, `Leave can be at most ${MAX_LEAVE_DAYS} days.`);
  if (o.kind === "Outing") { const no = outingRefusal(await hostelRules(inst), o); if (no) throw new HttpError(409, no); }
  if ((await openOutings(inst)).some((x) => x.student_id === o.student_id)) throw new HttpError(409, "That student already has an outing or leave open.");
  const gate = from.mods.includes("visitors");
  const kid = w.kids.get(o.student_id)!;
  if (gate && (check(await supabaseAdmin.from("gate_passes").select("id").eq("institution_id", inst).eq("for_kind", "Student").eq("person_ref", o.student_id).eq("pass_date", o.from).in("status", ["Pending approval", "Expected", "Left"]).limit(1)) as unknown[]).length) throw new HttpError(409, "The student already has a gate pass for that day.");
  const row = check(await supabaseAdmin.from("hostel_attendance").insert({
    institution_id: inst, student_id: o.student_id, att_date: o.from, kind: o.kind, out_time: o.out, back_on: o.back_on, back_by: o.back, reason: o.reason.slice(0, 80), collector: o.collector.slice(0, 80),
    consent_by: o.consent_by.slice(0, 80), consent_at: new Date().toISOString(), request_id: o.request_id, decided_by: me, status: "Approved",
  }).select("id").single()) as { id: string };
  let code = "";
  if (gate) {
    try {
      const pass = await insertPass(inst, "Student", {
        person_ref: o.student_id, name: kid.name, class_dept: kid.class_label.slice(0, 40), reason: o.kind, details: `Hostel · back ${nice(o.back_on)} ${o.back}`.slice(0, 200), pass_date: o.from, requested_at: nowHm(), status: "Expected",
        picked_up_by: o.collector.slice(0, 80), collector_name: o.collector.slice(0, 80), pickup_via: "Authorised", return_by: o.back, back_on: o.back_on, returnable: true, request_id: o.request_id, decided_by: me, decided_at: new Date().toISOString(), created_by: me,
      });
      code = pass.code;
      check(await supabaseAdmin.from("hostel_attendance").update({ gate_pass_id: pass.id }).eq("id", row.id).eq("institution_id", inst).select("id"));
    } catch (err) {
      if (code) await supabaseAdmin.from("gate_passes").update({ status: "Cancelled" }).eq("institution_id", inst).eq("code", code);
      await supabaseAdmin.from("hostel_attendance").delete().eq("id", row.id).eq("institution_id", inst);
      throw err;
    }
  }
  if (o.request_id) check(await supabaseAdmin.from("parent_requests").update({ status: "Approved" }).eq("id", o.request_id).eq("institution_id", inst).select("id"));
  await tellHostel(inst, o.student_id, SUBJECT.leave, `${o.kind} approved for ${kid.name}: leaves ${nice(o.from)} ${o.out}, back by ${o.back} on ${nice(o.back_on)}${code ? ` · gate pass ${code}` : ""}.`, from, { text: true });
  return { id: row.id, pass: code };
}

export const recordIn = z.object({ student_id: uid, kind: z.enum(["Home leave", "Outing"]), from: date, out: hm, back_on: date, back: hm, reason: z.string().trim().min(2, "Give the reason.").max(80), collector: z.string().trim().min(2, "Who takes the student?").max(80), guardian_id: uid, consent: z.literal(true, { message: "Confirm the parent has agreed." }) }).strict();
/** The warden records an outing with the consent a parent gave them. */
export async function record(inst: string, me: string, input: unknown, from: Sender) {
  const i = recordIn.parse(input); await need133();
  const g = check(await supabaseAdmin.from("student_guardians").select("relation, guardians:guardian_id!inner(institution_id, full_name)").eq("student_id", i.student_id).eq("guardian_id", i.guardian_id).eq("guardians.institution_id", inst).maybeSingle()) as unknown as { relation: string; guardians: { full_name: string } | { full_name: string }[] | null } | null;
  if (!g) throw new HttpError(404, "Choose a parent of this student.");
  const { guardian_id: _g, consent: _c, ...rest } = i;
  return approve(inst, me, { ...rest, consent_by: `${one(g.guardians)!.full_name} (recorded by the warden)`, request_id: null }, from);
}
/** The warden answers a request from the parent app; the consent is the parent's own tick. */
export async function decide(inst: string, me: string, id: string, input: unknown, from: Sender) {
  const i = z.object({ action: z.enum(["approve", "decline"]), reason: z.string().trim().max(200).optional() }).strict().parse(input); await need133();
  const r = check(await supabaseAdmin.from("parent_requests").select("id, code, details, student_id, status, g:guardian_id(full_name)").eq("id", uid.parse(id)).eq("institution_id", inst).eq("kind", "app").eq("req_type", LEAVE_REQUEST).maybeSingle()) as unknown as { id: string; code: string; details: string; student_id: string | null; status: string; g: { full_name: string } | { full_name: string }[] | null } | null;
  if (!r || !r.student_id) throw new HttpError(404, "Request not found.");
  if (!["Sent", "Approved"].includes(r.status)) throw new HttpError(409, "That request is already decided.");
  if (i.action === "decline") {
    if (!i.reason || i.reason.length < 3) throw new HttpError(400, "Tell the parent why.");
    if ((check(await supabaseAdmin.from("hostel_attendance").select("id").eq("institution_id", inst).eq("request_id", r.id).limit(1)) as unknown[]).length) throw new HttpError(409, "That request is already approved.");
    check(await supabaseAdmin.from("parent_requests").update({ status: "Declined" }).eq("id", r.id).eq("institution_id", inst).select("id"));
    await tellHostel(inst, r.student_id, SUBJECT.leave, `Request ${r.code} for ${await studentName(inst, r.student_id)} was not approved: ${i.reason}`, from);
    return { ok: true };
  }
  const d = parseLeave(r.details);
  if (!d) throw new HttpError(409, "This request has no dates the system can read. Record the outing yourself.");
  return approve(inst, me, { student_id: r.student_id, kind: d.kind, from: d.from, out: d.out, back_on: d.back_on, back: d.back, reason: d.note || d.kind, collector: d.collector, consent_by: `${one(r.g)?.full_name ?? "Parent"} (parent app)`, request_id: r.id }, from);
}

export async function move(inst: string, me: string, id: string, input: unknown, from: Sender) {
  const { action } = z.object({ action: z.enum(["out", "returned", "cancel"]) }).strict().parse(input); await need133();
  const r = check(await supabaseAdmin.from("hostel_attendance").select(COLS).eq("id", uid.parse(id)).eq("institution_id", inst).maybeSingle()) as unknown as Row | null;
  if (!r || r.kind === "Night roll call") throw new HttpError(404, "Not found.");
  const need = action === "returned" ? "Out" : "Approved";
  if (r.status !== need) throw new HttpError(409, "That can't be done in its current state.");
  // with a gate pass the gate's own record moves, and the register follows it
  if (r.gate_pass_id) { await passAction(inst, me, r.gate_pass_id, { action: action === "out" ? "left" : action }); return { ok: true }; }
  if (action === "out" && r.att_date > today()) throw new HttpError(409, "That leave starts on a later day.");
  if (action === "returned") { await ho.markReturned(inst, r.id); await tellHostel(inst, r.student_id, SUBJECT.returned, `${await studentName(inst, r.student_id)} is back in the hostel (${nowHm()}).`, from); return { ok: true }; }
  const done = check(await supabaseAdmin.from("hostel_attendance").update(action === "out" ? { status: "Out", out_time: nowHm() } : { status: "Cancelled" }).eq("id", r.id).eq("institution_id", inst).eq("status", "Approved").select("id")) as unknown[];
  if (!done.length) throw new HttpError(409, "That can't be done in its current state.");
  if (action === "out") { await awayOrHome(inst, r.student_id, r.kind, "away"); await tellHostel(inst, r.student_id, SUBJECT.left, `${await studentName(inst, r.student_id)} left the hostel at ${nowHm()}.`, from); }
  return { ok: true };
}

/** Asks a resident's parents to bring them back on time; once a day. */
export async function remind(inst: string, studentId: string, from: Sender) {
  const o = (await openOutings(inst)).find((x) => x.student_id === uid.parse(studentId) && x.status === "Out" && x.back_on);
  if (!o) throw new HttpError(409, "This student is not away with a return date.");
  if ((check(await supabaseAdmin.from("parent_messages").select("id").eq("institution_id", inst).eq("student_id", o.student_id).eq("subject", SUBJECT.remind).eq("sent_on", today()).limit(1)) as unknown[]).length) throw new HttpError(409, "A reminder has already gone out today.");
  const r = await tellHostel(inst, o.student_id, SUBJECT.remind, `Please bring ${await studentName(inst, o.student_id)} back to the hostel by ${o.back_by || "the evening"} on ${nice(o.back_on!)}.`, from, { text: true });
  if (!r.app) throw new HttpError(409, "No parent is linked to this student.");
  return { ok: true };
}
