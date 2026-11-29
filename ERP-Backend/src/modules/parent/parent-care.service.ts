import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { cleanName, removePrivateFile, storePrivateFile } from "../../lib/private-files";
import { homeworkData } from "./parent-learning.service";
import { childOf, hhmm, today } from "./parent-core";
import { transport } from "./parent-school.service";

/**
 * The Parent portal's homework hand-in, school bus detail and health uploads. As everywhere in this portal the child is
 * checked against the signed-in parent's own children, and a piece of work must belong to that child's class.
 */
const uid = z.string().uuid("Invalid id.");
const notThere = (e: { code?: string } | null | undefined) => !!e && ["42P01", "42703", "PGRST204", "PGRST205"].includes(e.code ?? "");
const NOT_ON = "This is not switched on for your school yet. Please contact the school office.";
export const WORK_BUCKET = "student-work";
export const HEALTH_BUCKET = "health-docs";

// ═════════════ homework and projects ═════════════
export async function work(inst: string, me: string, studentId?: unknown) {
  const { child } = await childOf(inst, me, studentId);
  const d = await homeworkData(inst, child);
  const done = await supabaseAdmin.from("parent_homework_done").select("homework_id, done_on").eq("institution_id", inst).eq("student_id", child.id).limit(500);
  if (done.error && !notThere(done.error)) check(done);
  const D = new Map(((done.data ?? []) as { homework_id: string; done_on: string }[]).map((x) => [x.homework_id, x.done_on]));
  // there is no separate project record: an assignment whose title says project or model is shown as one
  const project = (title: string) => /\b(project|model)\b/i.test(title);
  return {
    can_mark: !done.error,
    homework: d.homework.map((h) => ({ ...h, type: "Homework", done_on: D.get(h.id) ?? "" })),
    assignments: d.assignments.map((a) => ({ ...a, type: project(a.title) ? "Project" : "Assignment", done_on: "" })),
  };
}
/** The homework or assignment, only if it was set to this child's class and is published. */
async function ownWork(inst: string, me: string, studentId: string, kind: "homework" | "assignment", workId: string) {
  const { child } = await childOf(inst, me, studentId);
  const row = check(await supabaseAdmin.from(kind === "homework" ? "homework" : "assignments").select("id, section_id, status, due_on").eq("id", uid.parse(workId)).eq("institution_id", inst).maybeSingle()) as { id: string; section_id: string; status: string; due_on: string } | null;
  if (!row || row.section_id !== child.section_id || row.status === "Draft") throw new HttpError(404, "Work not found.");
  return { child, row };
}
export async function markDone(inst: string, me: string, input: unknown) {
  const i = z.object({ student_id: uid, homework_id: uid }).strict().parse(input);
  const { child, row } = await ownWork(inst, me, i.student_id, "homework", i.homework_id);
  const r = await supabaseAdmin.from("parent_homework_done").upsert({ institution_id: inst, homework_id: row.id, student_id: child.id, done_on: today(), created_by: me }, { onConflict: "homework_id,student_id" }).select("homework_id");
  if (notThere(r.error)) throw new HttpError(503, NOT_ON);
  check(r);
  return { ok: true };
}
export async function handIn(inst: string, me: string, studentId: string, kind: string, workId: string, fileName: string, mime: string, data: Buffer) {
  const k = z.enum(["homework", "assignment"]).parse(kind);
  const { child, row } = await ownWork(inst, me, uid.parse(studentId), k, workId);
  if (row.status === "Closed") throw new HttpError(409, "The teacher has closed this work.");
  const table = k === "homework" ? "hw_submissions" : "assignment_submissions";
  const column = k === "homework" ? "homework_id" : "assignment_id";
  const cur = await supabaseAdmin.from(table).select("id, status, file_path").eq(column, row.id).eq("student_id", child.id).maybeSingle();
  if (notThere(cur.error)) throw new HttpError(503, "Files can't be uploaded yet. Please hand the work to the teacher.");
  const had = check(cur) as { id: string; status: string; file_path: string | null } | null;
  if (had?.status === "Checked") throw new HttpError(409, "The teacher has already checked this work.");
  const path = await storePrivateFile(WORK_BUCKET, `${inst}/${child.id}`, mime, data);
  const fields = { institution_id: inst, [column]: row.id, student_id: child.id, submitted_on: today(), status: row.due_on < today() ? "Late" : "Submitted", file_name: cleanName(fileName), file_path: path };
  const saved = await supabaseAdmin.from(table).upsert(fields, { onConflict: `${column},student_id` }).select("id");
  if (saved.error) { await removePrivateFile(WORK_BUCKET, path); check(saved); }
  if (had?.file_path) await removePrivateFile(WORK_BUCKET, had.file_path);
  return { ok: true, late: fields.status === "Late" };
}

// ═════════════ school bus ═════════════
export const BUS_RULES = { away: 2, reach: true, late: true, off: true };
const rules = z.object({ away: z.number().int().min(1).max(5), reach: z.boolean(), late: z.boolean(), off: z.boolean() }).strict();
const clock = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" });
export async function bus(inst: string, me: string, studentId?: unknown) {
  const { child } = await childOf(inst, me, studentId);
  const base = await transport(inst, me, child.id);
  if (!base.allocated) return { ...base, extra: null };
  const al = check(await supabaseAdmin.from("tr_allocations").select("route_id, stop_id").eq("institution_id", inst).eq("student_id", child.id).maybeSingle()) as { route_id: string; stop_id: string | null };
  const day = today(); const from = new Date(`${day}T00:00:00+05:30`).toISOString();
  const [route, vehicle, updates, alerts, boarding, manager, pref] = await Promise.all([
    supabaseAdmin.from("tr_routes").select("distance_km, first_pickup, at_school").eq("id", al.route_id).eq("institution_id", inst).maybeSingle(),
    base.vehicle ? supabaseAdmin.from("tr_vehicles").select("*").eq("institution_id", inst).eq("reg_no", base.vehicle.reg_no).maybeSingle() : Promise.resolve({ data: null, error: null }),
    supabaseAdmin.from("tr_updates").select("id, utype, message, created_at").eq("institution_id", inst).eq("route_id", al.route_id).gte("created_at", from).order("created_at", { ascending: false }).limit(50),
    al.stop_id ? supabaseAdmin.from("tr_alerts").select("stop_name, at").eq("institution_id", inst).eq("stop_id", al.stop_id).gte("at", from).order("at").limit(50) : Promise.resolve({ data: [], error: null }),
    supabaseAdmin.from("tr_boardings").select("ttype, status, at").eq("institution_id", inst).eq("student_id", child.id).eq("trip_on", day).order("at"),
    supabaseAdmin.from("user_profiles").select("first_name, last_name, phone, roles:role_id!inner(name)").eq("institution_id", inst).eq("roles.name", "TransportManager").eq("status", "active").limit(1).maybeSingle(),
    supabaseAdmin.from("parent_notify_prefs").select("prefs").eq("profile_id", me).eq("institution_id", inst).maybeSingle(),
  ]);
  if (pref.error && !notThere(pref.error)) check(pref);
  const v = check(vehicle) as { seats?: number; make_model?: string; gps?: string; fitness_until?: string | null; vtype?: string; vehicle_id?: string; id?: string } | null;
  const driver = v?.id ? check(await supabaseAdmin.from("tr_drivers").select("*").eq("institution_id", inst).eq("vehicle_id", v.id).eq("status", "Active").limit(1).maybeSingle()) as { licence_until?: string | null; experience_years?: number | null } | null : null;
  const r = check(route) as { distance_km: number | null; first_pickup: string | null; at_school: string | null } | null;
  const m = check(manager) as { first_name: string; last_name: string; phone: string | null } | null;
  const saved = (pref.data as { prefs?: { bus?: unknown } } | null)?.prefs?.bus;
  const minutes = r?.first_pickup && r.at_school ? (Number(r.at_school.slice(0, 2)) * 60 + Number(r.at_school.slice(3, 5))) - (Number(r.first_pickup.slice(0, 2)) * 60 + Number(r.first_pickup.slice(3, 5))) : 0;
  return {
    ...base,
    extra: {
      date: day, distance_km: r?.distance_km ?? null, minutes: minutes > 0 ? minutes : null,
      vehicle: v ? { seats: v.seats ?? null, model: v.make_model ?? "", gps: v.gps ?? "None", fitness_until: v.fitness_until ?? null } : null,
      driver: driver ? { licence_until: driver.licence_until ?? null, experience: driver.experience_years ?? null } : null,
      manager: m ? { name: `${m.first_name} ${m.last_name}`.trim(), mobile: m.phone } : null,
      updates: ((check(updates) ?? []) as { id: string; utype: string; message: string; created_at: string }[]).map((u) => ({ id: u.id, type: u.utype, message: u.message, time: clock(u.created_at) })),
      alerts: [
        ...((check(alerts) ?? []) as { stop_name: string; at: string }[]).map((a) => ({ time: clock(a.at), alert: `Alert sent for ${a.stop_name}` })),
        ...((check(boarding) ?? []) as { ttype: string; status: string; at: string }[]).map((b) => ({ time: clock(b.at), alert: `${b.status} · ${b.ttype.toLowerCase()} trip` })),
      ].sort((a, b) => a.time.localeCompare(b.time)),
      rules: rules.safeParse(saved).success ? rules.parse(saved) : BUS_RULES, can_save: !pref.error,
      first_pickup: hhmm(r?.first_pickup),
    },
  };
}
export async function saveBusRules(inst: string, me: string, input: unknown) {
  const i = rules.parse(input);
  await childOf(inst, me);
  const cur = await supabaseAdmin.from("parent_notify_prefs").select("prefs").eq("profile_id", me).eq("institution_id", inst).maybeSingle();
  if (notThere(cur.error)) throw new HttpError(503, NOT_ON);
  const prefs = (check(cur) as { prefs: Record<string, unknown> } | null)?.prefs ?? {};
  check(await supabaseAdmin.from("parent_notify_prefs").upsert({ profile_id: me, institution_id: inst, prefs: { ...prefs, bus: i }, updated_at: new Date().toISOString() }, { onConflict: "profile_id" }).select("profile_id"));
  return { ok: true };
}

// ═════════════ health: a note or a vaccination card for the school nurse ═════════════
export async function healthUpdate(inst: string, me: string, input: unknown) {
  const i = z.object({ student_id: uid, kind: z.enum(["Vaccination card", "Medical note"]), details: z.string().trim().min(3, "Write what has changed.").max(300) }).strict().parse(input);
  const { fam, child } = await childOf(inst, me, i.student_id);
  const open = (check(await supabaseAdmin.from("parent_health_updates").select("id").eq("institution_id", inst).eq("student_id", child.id).eq("status", "Pending").limit(10)) ?? []) as unknown[];
  if (open.length >= 5) throw new HttpError(409, "Your earlier updates are still waiting with the school nurse.");
  return check(await supabaseAdmin.from("parent_health_updates").insert({ institution_id: inst, student_id: child.id, parent_name: fam.guardian.full_name.slice(0, 80), kind: i.kind, details: i.details, attachment: "" }).select("id, code").single());
}
/** The document for the parent's own update, while it still waits for the nurse. */
export async function attachHealthFile(inst: string, me: string, id: string, fileName: string, mime: string, data: Buffer) {
  const row = check(await supabaseAdmin.from("parent_health_updates").select("id, student_id, status").eq("id", uid.parse(id)).eq("institution_id", inst).maybeSingle()) as { id: string; student_id: string; status: string } | null;
  if (!row) throw new HttpError(404, "Update not found.");
  const { child } = await childOf(inst, me, row.student_id);
  if (row.status !== "Pending") throw new HttpError(409, "The school nurse has already seen this.");
  const probe = await supabaseAdmin.from("parent_health_updates").select("attachment_path").eq("id", row.id).maybeSingle();
  if (notThere(probe.error)) throw new HttpError(503, "Files can't be uploaded yet. Please hand the document to the school nurse.");
  const old = (check(probe) as { attachment_path: string | null } | null)?.attachment_path;
  const path = await storePrivateFile(HEALTH_BUCKET, `${inst}/${child.id}`, mime, data);
  check(await supabaseAdmin.from("parent_health_updates").update({ attachment: cleanName(fileName), attachment_path: path }).eq("id", row.id).eq("institution_id", inst).select("id"));
  if (old) await removePrivateFile(HEALTH_BUCKET, old);
  return { ok: true };
}
