import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { isOverdue, missing, ready133 } from "./hostel-rules";
import { studentName, SUBJECT, tellHostel } from "./hostel-notify";

/** What other portals' code calls into the hostel: the gate moving a resident's pass, and complaints for the Principal. */

/**
 * The gate (or the School Admin) moved a gate pass. If it is a resident's outing or home leave, the hostel register
 * follows: out when they leave, back when they return, closed when the pass is not used.
 */
export async function passMoved(inst: string, passId: string, move: "approve" | "reject" | "left" | "returned" | "cancel", at: string, by: string | null = null) {
  try {
    if (move === "approve" || !(await ready133())) return;
    const change = move === "left" ? { status: "Out", out_time: at } : move === "returned" ? { status: "Returned", in_time: at } : { status: "Cancelled" };
    const from = move === "left" ? ["Approved"] : move === "returned" ? ["Out"] : ["Approved"];
    const rows = check(await supabaseAdmin.from("hostel_attendance").update(change).eq("institution_id", inst).eq("gate_pass_id", passId).in("status", from).select("student_id, kind")) as { student_id: string; kind: string }[];
    const row = rows[0];
    if (!row) return;
    await awayOrHome(inst, row.student_id, row.kind, move === "left" ? "away" : "home");
    // the gate already tells the parents when their child leaves; the hostel says when they are back
    if (move === "returned") await tellHostel(inst, row.student_id, SUBJECT.returned, `${await studentName(inst, row.student_id)} is back in the hostel (${at}).`, { profile: by, mods: [] });
  } catch (err) {
    console.error("Hostel register did not follow the gate:", err instanceof Error ? err.message : err);
  }
}

/** A resident on home leave shows as such on their bed until they are back. */
export async function awayOrHome(inst: string, studentId: string, kind: string, where: "away" | "home") {
  if (kind !== "Home leave") return;
  check(await supabaseAdmin.from("hostel_allocations").update({ status: where === "away" ? "On home leave" : "Active" }).eq("institution_id", inst).eq("student_id", studentId).eq("status", where === "away" ? "Active" : "On home leave").select("id"));
}

/** Hostel complaints a school leader should know about: urgent ones still open, and any past their date. */
export async function pressingComplaints(inst: string): Promise<{ id: string; code: string; issue: string; room_code: string; urgent: boolean; overdue: boolean }[]> {
  const r = await supabaseAdmin.from("hostel_complaints").select("id, code, issue, room_code, status, raised_on, urgent, raised_at, due_at").eq("institution_id", inst).neq("status", "Resolved").order("raised_on").limit(500);
  if (r.error && missing(r.error)) return [];
  return ((check(r) ?? []) as { id: string; code: string; issue: string; room_code: string; status: string; raised_on: string; urgent: boolean; raised_at: string | null; due_at: string | null }[])
    .map((c) => ({ id: c.id, code: c.code, issue: c.issue, room_code: c.room_code, urgent: c.urgent, overdue: isOverdue(c) }))
    .filter((c) => c.urgent || c.overdue);
}
