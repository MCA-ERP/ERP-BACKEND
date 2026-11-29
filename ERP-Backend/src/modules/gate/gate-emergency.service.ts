import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { addIncident, emergencyContacts, setIncident } from "../school/campus.service";
import { roster, rosterStudent } from "../school/student-mgmt.service";
import { soft } from "../school/gate-shared";
import { schoolTextChannels, sendSchoolText } from "../messaging/messaging.service";
import { whoAmI } from "../teacher/teacher.service";

/** Emergencies at the gate: who to call about a student, and alerts and drills with their all clear. */
const uid = z.string().uuid("Invalid id.");
const one = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? v[0] ?? null : v ?? null);
const digits = (s: string) => s.replace(/\D/g, "").slice(-10);
const cls = (label: string) => (label ? `Class ${label.replace(/^(Grade|Class)\s+/i, "")}` : "");

// ═════════════ student contacts ═════════════
export async function contactStudents(inst: string) {
  return { students: (await roster(inst)).items.filter((x) => x.status === "Enrolled" || x.enrol_status === "Enrolled").slice(0, 5000).map((x) => ({ id: x.id, name: x.name, class_label: cls(x.class_label) })) };
}

export interface Call { name: string; relation: string; phone: string; emergency: boolean }
/** Parents and guardians first-hand, then any emergency number on record that is not one of theirs. */
export function callList(guardians: { name: string; relation: string; phone: string }[], emergency: { name: string; phone: string }[]): Call[] {
  const wanted = emergency.filter((e) => digits(e.phone).length === 10);
  const order = (r: string) => { const i = ["Father", "Mother"].indexOf(r); return i < 0 ? 2 : i; };
  const out: Call[] = guardians.filter((g) => g.phone && g.phone !== "-").sort((a, b) => order(a.relation) - order(b.relation)).map((g) => ({ ...g, emergency: wanted.some((e) => digits(e.phone) === digits(g.phone)) }));
  for (const e of wanted) if (!out.some((c) => digits(c.phone) === digits(e.phone))) out.push({ name: e.name || "Emergency contact", relation: "", phone: e.phone, emergency: true });
  return out;
}

export async function studentContact(inst: string, studentId: string, actor: { id: string; email: string }) {
  const s = await rosterStudent(inst, uid.parse(studentId));
  if (!s) throw new HttpError(404, "Student not found.");
  const [p, h, g, sec, bus] = await Promise.all([
    supabaseAdmin.from("student_profiles").select("blood_group, medical_notes, emergency_contact_name, emergency_contact_phone").eq("student_id", s.id).maybeSingle(),
    supabaseAdmin.from("student_health").select("blood_group, allergies, conditions, contact1_name, contact1_mobile, contact2_name, contact2_mobile").eq("student_id", s.id).eq("institution_id", inst).maybeSingle(),
    supabaseAdmin.from("student_guardians").select("relation, guardians:guardian_id!inner(institution_id, full_name, phone, emergency_name, emergency_phone)").eq("student_id", s.id).eq("guardians.institution_id", inst).limit(20),
    s.section_id ? supabaseAdmin.from("sections").select("t:class_teacher_id(first_name, last_name)").eq("id", s.section_id).eq("institution_id", inst).maybeSingle() : Promise.resolve({ data: null, error: null }),
    supabaseAdmin.from("tr_allocations").select("rt:route_id(name)").eq("institution_id", inst).eq("student_id", s.id).limit(1),
  ]);
  const P = check(p) as { blood_group: string | null; medical_notes: string | null; emergency_contact_name: string | null; emergency_contact_phone: string | null } | null;
  const H = check(h) as { blood_group: string; allergies: string; conditions: string; contact1_name: string; contact1_mobile: string; contact2_name: string; contact2_mobile: string } | null;
  const G = check(g) as unknown as { relation: string; guardians: { full_name: string; phone: string; emergency_name: string | null; emergency_phone: string | null } | { full_name: string; phone: string; emergency_name: string | null; emergency_phone: string | null }[] }[];
  const guardians = G.map((x) => ({ x, who: one(x.guardians)! })).filter((y) => y.who);
  const t = one((check(sec as never) as { t: { first_name: string; last_name: string } | { first_name: string; last_name: string }[] | null } | null)?.t);
  const route = one((check(bus) as unknown as { rt: { name: string } | { name: string }[] | null }[])[0]?.rt)?.name ?? "";
  // a look at a child's contacts and medical notes is itself recorded
  await supabaseAdmin.from("audit_logs").insert({ actor_id: actor.id, actor_email: actor.email, institution_id: inst, action: "VIEW student emergency contacts", entity_name: "gate", entity_id: s.id });
  return {
    id: s.id, name: s.name, class_label: cls(s.class_label), admission_no: s.registration_no,
    blood_group: H?.blood_group || P?.blood_group || "",
    medical: [...new Set([H?.allergies, H?.conditions, P?.medical_notes].map((x) => (x ?? "").trim()).filter(Boolean))].join(" · "),
    class_teacher: t ? `${t.first_name} ${t.last_name}`.trim() : "",
    transport: route,
    calls: callList(
      guardians.map(({ x, who }) => ({ name: who.full_name, relation: x.relation, phone: who.phone })),
      [{ name: H?.contact1_name ?? "", phone: H?.contact1_mobile ?? "" }, { name: H?.contact2_name ?? "", phone: H?.contact2_mobile ?? "" }, { name: P?.emergency_contact_name ?? "", phone: P?.emergency_contact_phone ?? "" }, ...guardians.map(({ who }) => ({ name: who.emergency_name ?? "", phone: who.emergency_phone ?? "" }))],
    ),
  };
}

// ═════════════ alerts and drills ═════════════
export const ALERT_TYPES = ["Evacuation drill", "Fire", "Medical emergency", "Earthquake", "Lockdown", "Intruder", "Severe weather"] as const;
export const AREAS = ["Whole campus", "Main gate", "Assembly ground", "Classroom block", "Laboratories", "Library", "Playground", "Canteen", "Bus bay"] as const;
export const AUDIENCES = ["staff", "parents", "transport", "police"] as const;
export const isDrill = (atype: string, message: string) => /\bdrill\b/i.test(`${atype} ${message}`);
interface Row { id: string; atype: string; area: string; message: string; drill: boolean; tell: string; incident_id: string | null; raised_at: string; cleared_at: string | null; note: string }
const COLS = "id, atype, area, message, drill, tell, incident_id, raised_at, cleared_at, note";

export async function alerts(inst: string) {
  const list = soft<Row>(await supabaseAdmin.from("gate_alerts").select(COLS).eq("institution_id", inst).order("raised_at", { ascending: false }).limit(500));
  return { types: ALERT_TYPES, areas: AREAS, items: list.map(({ incident_id: _i, ...x }) => x) };
}

async function schoolPhones(inst: string, only?: string[]) {
  const r = check(await supabaseAdmin.from("user_profiles").select("phone, status, roles:role_id(name)").eq("institution_id", inst).limit(5000)) as unknown as { phone: string | null; status: string; roles: { name: string } | { name: string }[] | null }[];
  return [...new Set(r.filter((x) => { const role = one(x.roles)?.name ?? ""; return x.status.toLowerCase() === "active" && (only ? only.includes(role) : !["Parent", "Student", "Applicant"].includes(role)); }).map((x) => x.phone ?? "").filter((p) => digits(p).length === 10))];
}

/** Sends one alert (or its all clear) to the chosen audiences and says what really went out. */
async function broadcast(inst: string, me: string, id: string, tell: string[], subject: string, message: string) {
  let parents = 0; let sms = 0;
  if (tell.includes("parents")) {
    const g = check(await supabaseAdmin.from("guardians").select("id").eq("institution_id", inst).limit(20000)) as { id: string }[];
    for (let k = 0; k < g.length; k += 500) check(await supabaseAdmin.from("parent_messages").insert(g.slice(k, k + 500).map((x) => ({ institution_id: inst, kind: "notification", guardian_id: x.id, subject, body: message, channel: "App", created_by: me }))).select("id"));
    parents = g.length;
  }
  const staff = tell.includes("staff");
  if ((staff || tell.includes("transport")) && (await schoolTextChannels("gate_alert")).includes("sms")) {
    const phones = new Set(await schoolPhones(inst, staff ? undefined : ["TransportManager", "Driver"]));
    if (tell.includes("transport")) {
      const d = check(await supabaseAdmin.from("tr_drivers").select("mobile").eq("institution_id", inst).eq("status", "Active").limit(2000)) as { mobile: string | null }[];
      for (const x of d) if (x.mobile && digits(x.mobile).length === 10) phones.add(x.mobile);
    }
    if (phones.size) sms = await sendSchoolText({ key: "gate_alert", institutionId: inst, channels: ["sms"], phones: [...phones], variables: { message }, relatedId: id, createdBy: me });
  }
  return { parents, sms };
}

/** What the desk is told after raising: what went out, and what it still has to do by phone. */
export function sentSummary(tell: string[], parents: number, sms: number, police: string) {
  const parts: string[] = [];
  if (tell.includes("staff")) parts.push("Staff see it on their notifications");
  if (tell.includes("transport") && !tell.includes("staff")) parts.push("The Transport Manager sees it on their notifications");
  if (tell.includes("staff") || tell.includes("transport")) parts.push(sms ? `${sms} text${sms === 1 ? "" : "s"} queued` : "no texts were sent (SMS is not set up)");
  if (tell.includes("parents")) parts.push(`${parents} parent${parents === 1 ? "" : "s"} told in the parent app`);
  if (tell.includes("police")) parts.push(`call the police now${police ? ` on ${police}` : ""}: the portal cannot call them`);
  return `${parts.join(" · ")}.`;
}

export async function raiseAlert(inst: string, me: string, input: unknown) {
  const i = z.object({ atype: z.enum(ALERT_TYPES), area: z.enum(AREAS), message: z.string().trim().min(3, "Say what staff should do.").max(200), tell: z.array(z.enum(AUDIENCES)).min(1, "Choose who to tell.").max(4) }).strict().parse(input);
  const tell = [...new Set(i.tell)]; const drill = isDrill(i.atype, i.message);
  const open = soft<{ id: string }>(await supabaseAdmin.from("gate_alerts").select("id").eq("institution_id", inst).eq("atype", i.atype).eq("area", i.area).is("cleared_at", null).gte("raised_at", new Date(Date.now() - 86400000).toISOString()).limit(1));
  if (open.length) throw new HttpError(409, "That alert is already active. Give its all clear first.");
  const made = check(await supabaseAdmin.from("gate_alerts").insert({ institution_id: inst, atype: i.atype, area: i.area, message: i.message, drill, tell: tell.join(","), raised_by: me }).select("id").single()) as { id: string };
  // a real emergency also goes into the School Admin's incident register
  if (!drill) {
    const who = await whoAmI(inst, me);
    const inc = await addIncident(inst, { what: `${i.atype}: ${i.message}`.slice(0, 200), location: i.area, reported_by: (who.name || "Security desk").slice(0, 80), severity: "High" }) as unknown as { id: string };
    check(await supabaseAdmin.from("gate_alerts").update({ incident_id: inc.id }).eq("id", made.id).eq("institution_id", inst).select("id"));
  }
  const sent = await broadcast(inst, me, made.id, tell, "Gate · emergency alert", `${drill ? "DRILL. " : ""}${i.atype} · ${i.area}: ${i.message}`);
  const police = tell.includes("police") ? (await emergencyContacts(inst)).items.find((x) => /police/i.test(x.service))?.number ?? "" : "";
  return { id: made.id, drill, summary: sentSummary(tell, sent.parents, sent.sms, police) };
}

export async function allClear(inst: string, me: string, id: string, input: unknown) {
  const { note } = z.object({ note: z.string().trim().max(200).optional() }).strict().parse(input ?? {});
  const r = check(await supabaseAdmin.from("gate_alerts").update({ cleared_at: new Date().toISOString(), cleared_by: me, note: note ?? "" }).eq("id", uid.parse(id)).eq("institution_id", inst).is("cleared_at", null).select("atype, area, drill, tell, incident_id")) as { atype: string; area: string; drill: boolean; tell: string; incident_id: string | null }[];
  if (!r.length) throw new HttpError(409, "The all clear was already given.");
  const a = r[0];
  if (a.incident_id) await setIncident(inst, a.incident_id, { status: "Closed" }).catch(() => undefined);
  await broadcast(inst, me, id, a.tell.split(","), "Gate · all clear", `${a.drill ? "DRILL. " : ""}All clear · ${a.atype} · ${a.area}.`);
  return { ok: true };
}
