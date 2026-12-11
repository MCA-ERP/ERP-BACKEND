import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { schoolCache } from "../../lib/school-cache";

/** What the School Admin's visitor module, the Visitor & Security portal and the other portals share about the gate. */
export const gateToday = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
export const gateNow = () => new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" });

/** A read of something migration 127 adds: until it is applied the other portals see nothing instead of failing. */
export function soft<T>(res: { data: unknown; error: { code?: string; message: string } | null }): T[] {
  if (res.error && (["42P01", "42703", "PGRST204", "PGRST205"].includes(res.error.code ?? "") || /does not exist|schema cache/i.test(res.error.message))) return [];
  return (check(res as never) ?? []) as T[];
}

/** An emergency alert or drill raised at the gate that has not had its all clear (the last day's only). */
export interface OpenAlert { id: string; atype: string; area: string; message: string; drill: boolean; tell: string; raised_at: string }
const alertCache = schoolCache<OpenAlert[]>(["gate"], 10_000);
export const openAlerts = (inst: string, audience: "staff" | "transport" = "staff"): Promise<OpenAlert[]> => alertCache.get(`${inst}:${audience}`, () => readAlerts(inst, audience));
async function readAlerts(inst: string, audience: "staff" | "transport"): Promise<OpenAlert[]> {
  const since = new Date(Date.now() - 86400000).toISOString();
  const rows = soft<OpenAlert>(await supabaseAdmin.from("gate_alerts").select("id, atype, area, message, drill, tell, raised_at").eq("institution_id", inst).is("cleared_at", null).gte("raised_at", since).order("raised_at", { ascending: false }).limit(10));
  return rows.filter((a) => a.tell.split(",").includes("staff") || (audience === "transport" && a.tell.split(",").includes("transport")));
}
export const alertTitle = (a: { atype: string; area: string; drill: boolean }) => `${a.drill ? "Drill" : "Emergency"} · ${a.atype} · ${a.area}`;

/**
 * Tells every parent linked to a student, in the parent app. The school filter is on the student and on the guardian, so
 * an id from another school reaches nobody.
 */
export async function tellParents(inst: string, studentId: string, subject: string, body: string, by: string | null = null): Promise<number> {
  const st = check(await supabaseAdmin.from("students").select("id").eq("id", studentId).eq("institution_id", inst).maybeSingle());
  if (!st) return 0;
  const links = (check(await supabaseAdmin.from("student_guardians").select("guardian_id, guardians:guardian_id!inner(institution_id)").eq("student_id", studentId).eq("guardians.institution_id", inst).limit(20)) ?? []) as unknown as { guardian_id: string }[];
  if (!links.length) return 0;
  check(await supabaseAdmin.from("parent_messages").insert(links.map((l) => ({ institution_id: inst, kind: "notification", guardian_id: l.guardian_id, student_id: studentId, subject, body: body.slice(0, 2000), channel: "App", created_by: by }))).select("id"));
  return links.length;
}

export type PassMove = "approve" | "reject" | "left" | "returned" | "cancel";
/** What the parents of a student are told when the school moves their child's gate pass. */
export function passNotice(move: PassMove, p: { code: string; name: string; picked_up_by: string }, at: string): [string, string] | null {
  const who = p.picked_up_by ? ` with ${p.picked_up_by}` : "";
  if (move === "approve") return ["Gate pass approved", `${p.name} may leave early${who} · gate pass ${p.code}`];
  if (move === "reject") return ["Gate pass not approved", `The early-leave request for ${p.name} was not approved · ${p.code}`];
  if (move === "left") return ["Gate pass · left school", `${p.name} left early${who} at ${at} · gate pass ${p.code}`];
  if (move === "cancel") return ["Gate pass cancelled", `Gate pass ${p.code} for ${p.name} was cancelled`];
  return null;
}
