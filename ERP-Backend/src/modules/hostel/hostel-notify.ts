import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { tellFamily, type Sender } from "../health/health-notify";

/**
 * Hostel messages to a resident's own parents: in the parent app, and by SMS / WhatsApp when the school's plan has it
 * and the platform has set the provider up. Subjects start with "Hostel ·" or "Mess ·" (Sent Messages).
 */
export const SUBJECT = {
  allocated: "Hostel · Bed allotted",
  moved: "Hostel · Room changed",
  vacated: "Hostel · Bed vacated",
  application: "Hostel · Your application",
  leave: "Hostel · Outing and home leave",
  left: "Hostel · Left the hostel",
  returned: "Hostel · Back in the hostel",
  remind: "Hostel · Return reminder",
  complaint: "Hostel · Your complaint",
  mess: "Mess · Your request",
  bill: "Mess · Monthly charge",
} as const;
export type { Sender };

/** Sends to the child's parents; the record is already saved, so a failure here is only logged. */
export async function tellHostel(inst: string, studentId: string, subject: string, body: string, from: Sender, options: { text?: boolean } = {}) {
  try { return await tellFamily(inst, studentId, subject, body, from, { text: options.text, key: "hostel_alert" }); }
  catch (err) { console.error("Hostel message failed:", err instanceof Error ? err.message : err); return { app: 0, texted: 0 }; }
}

/** A student's first and last name, for the words of a message. */
export async function studentName(inst: string, id: string) {
  const s = check(await supabaseAdmin.from("students").select("first_name, last_name").eq("id", id).eq("institution_id", inst).maybeSingle()) as { first_name: string; last_name: string } | null;
  return s ? `${s.first_name} ${s.last_name}`.trim() : "Your child";
}
