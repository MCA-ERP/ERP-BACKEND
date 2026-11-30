import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { openAlerts, alertTitle } from "../school/gate-shared";
import { raiseTicket } from "../teacher/teacher.service";
import { NURSE, nowHm, today } from "./health-rules";
import { SUBJECT } from "./health-notify";
import { dosesSince, enrolled, healthRules, medicines, one, parentRequests, plural } from "./health-data";
import { sickRoom } from "./care.service";
import { vaccinations } from "./records.service";
import { seriousIncidents } from "./health-incidents";

/** The Health & Counselling portal's home: overview, notifications, search, sent messages and settings. */
const BASE = "/health";
export const HREF = {
  dashboard: `${BASE}/dashboard/health-dashboard`, records: `${BASE}/records/medical-records`, infirmary: `${BASE}/infirmary/infirmary`,
  visits: `${BASE}/visits/health-visits`, incidents: `${BASE}/incidents/incidents`, counselling: `${BASE}/counselling/counselling`, reports: `${BASE}/reports/health-reports`,
};
const time = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" });
const dayOf = (iso: string) => new Date(iso).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

/** The clock time inside "12:30 daily"; empty for "As needed" or "Before PE". */
export const clockOf = (when: string) => /\b([01]?\d|2[0-3]):[0-5]\d\b/.exec(when)?.[0] ?? "";
/** Today's timed medicines with a signed consent that are still to be given. */
export function dueNow<M extends { id: string; consent: boolean; dose_when: string; starts?: string | null }>(meds: M[], given: Set<string>, on: string) {
  return meds.filter((m) => m.consent && !!clockOf(m.dose_when) && (!m.starts || m.starts <= on) && !given.has(m.id));
}

interface Session { id: string; session_at: string; referred_by: string; status: string }
const sessionsToday = async (inst: string, on: string) => (check(await supabaseAdmin.from("counselling_sessions").select("id, session_at, referred_by, status").eq("institution_id", inst).gte("session_at", `${on}T00:00:00+05:30`).lte("session_at", `${on}T23:59:59+05:30`).order("session_at").limit(200)) ?? []) as Session[];

/** What the overview and the bell both start from. */
async function now(inst: string) {
  const on = today();
  const [room, meds, people, vax, sessions, consents, updates, visits] = await Promise.all([
    sickRoom(inst), medicines(inst, { from: on }), enrolled(inst), vaccinations(inst), sessionsToday(inst, on), parentRequests(inst, "Medication consent"),
    supabaseAdmin.from("parent_health_updates").select("id", { count: "exact", head: true }).eq("institution_id", inst).eq("status", "Pending"),
    supabaseAdmin.from("medical_visits").select("id", { count: "exact", head: true }).eq("institution_id", inst).eq("visit_date", on),
  ]);
  const K = new Map(people.map((p) => [p.id, p]));
  const here = meds.filter((m) => K.has(m.student_id));
  const given = new Set((await dosesSince(here.map((m) => m.id), on)).map((d) => d.medication_id));
  return {
    on, room, sessions, vax, visits: visits.count ?? 0, updates: updates.count ?? 0,
    due: dueNow(here, given, on),
    unsigned: here.filter((m) => !m.consent).map((m) => ({ id: m.id, student: K.get(m.student_id)!.name, medicine: m.medicine })),
    consents: consents.filter((c) => c.status === "Sent"),
  };
}

export async function dashboard(inst: string) {
  const x = await now(inst);
  const times = [...new Set(x.due.map((m) => clockOf(m.dose_when)))].sort();
  const toCome = x.sessions.filter((s) => s.status === "Scheduled" && time(s.session_at) >= nowHm()).length;
  return {
    date: x.on, time: nowHm(),
    room: { in_use: x.room.resting.length, beds: x.room.beds, resting: x.room.resting.slice(0, 20).map((r) => ({ id: r.id, bed: r.bed, student: r.student, class_label: r.class_label, complaint: r.complaint, in_time: r.in_time, allergy: r.allergy })) },
    visits_today: x.visits,
    medicines_due: { count: x.due.length, times },
    counselling: { today: x.sessions.length, to_come: toCome },
    attention: {
      vaccination_due: x.vax.counts.students,
      unsigned: x.unsigned.slice(0, 10),
      consents: x.consents.length,
      updates: x.updates,
    },
  };
}

// ═════════════ notifications and the bell ═════════════
export interface Note { key: string; tone: "bad" | "warn" | "info"; mark: string; title: string; note: string; when: string; href: string; read: boolean }
export async function notifications(inst: string, profile: string): Promise<{ items: Note[]; unread: number }> {
  const [x, serious, tickets, reads, alerts] = await Promise.all([
    now(inst), seriousIncidents(inst),
    supabaseAdmin.from("hd_tickets").select("id, code, subject").eq("institution_id", inst).eq("created_by", profile).eq("status", "Waiting on you").limit(20),
    supabaseAdmin.from("staff_notification_reads").select("key").eq("profile_id", profile).limit(5000),
    openAlerts(inst),
  ]);
  const R = new Set(((check(reads) ?? []) as { key: string }[]).map((r) => r.key));
  const items: Note[] = [];
  const add = (n: Omit<Note, "read">) => { const key = n.key.slice(0, 120); items.push({ ...n, key, read: R.has(key) }); };
  for (const a of alerts) add({ key: `alert:${a.id}`, tone: "bad", mark: "!", title: alertTitle(a), note: a.message, when: "Today", href: `${HREF.dashboard}?tab=notifications` });
  for (const s of serious) add({ key: `incident:${s.id}`, tone: "bad", mark: "!", title: `Serious incident ${s.code}`, note: `${s.student} · ${s.what}`, when: s.date === x.on ? "Today" : s.date, href: `${HREF.incidents}?tab=register&q=${s.code}` });
  const resting = x.room.resting;
  if (resting.length) add({ key: `health-room:${resting.map((r) => r.id.slice(0, 8)).join(",")}`, tone: "warn", mark: "+", title: `${plural(resting.length, "student")} in the sick room`, note: resting.map((r) => `${r.complaint}${r.bed ? ` (Bed ${r.bed})` : ""}`).join(" · "), when: "Today", href: `${HREF.infirmary}?tab=sick-room` });
  for (const m of x.unsigned.slice(0, 10)) add({ key: `health-unsigned:${m.id}`, tone: "bad", mark: "!", title: "Medicine without consent", note: `${m.medicine} · consent not signed`, when: "Today", href: `${HREF.records}?tab=medication` });
  for (const s of x.sessions.filter((s) => s.status === "Scheduled")) add({ key: `health-session:${s.id}`, tone: "info", mark: "C", title: `Counselling at ${time(s.session_at)}`, note: s.referred_by, when: "Today", href: `${HREF.counselling}?tab=appointments` });
  if (x.consents.length) add({ key: `health-consents:${x.consents.map((c) => c.code).join(",")}`, tone: "info", mark: "M", title: `${plural(x.consents.length, "parent consent")} waiting`, note: "Approve or decline", when: "", href: `${HREF.records}?tab=parent-consents` });
  if (x.updates) add({ key: `health-updates:${x.on}:${x.updates}`, tone: "info", mark: "U", title: `${plural(x.updates, "health update")} from parents`, note: "Accept or return", when: "", href: `${HREF.records}?tab=parent-consents` });
  if (x.vax.counts.students) add({ key: `health-vax:${x.vax.counts.students}`, tone: "warn", mark: "V", title: "Vaccinations due", note: `${plural(x.vax.counts.students, "student")} · remind parents`, when: "", href: `${HREF.records}?tab=vaccinations` });
  for (const t of (check(tickets) ?? []) as { id: string; code: string; subject: string }[]) add({ key: `hd:${t.id}`, tone: "warn", mark: "?", title: `${t.code} is waiting on you`, note: t.subject, when: "", href: `${BASE}/dashboard/help-desk?tab=my-requests` });
  return { items, unread: items.filter((n) => !n.read).length };
}
export async function markRead(inst: string, profile: string, input: unknown) {
  const { keys } = z.object({ keys: z.array(z.string().max(120)).max(200).optional() }).strict().parse(input ?? {});
  const list = keys?.length ? keys : (await notifications(inst, profile)).items.map((n) => n.key);
  if (list.length) check(await supabaseAdmin.from("staff_notification_reads").upsert(list.map((key) => ({ profile_id: profile, key })), { onConflict: "profile_id,key" }).select("key"));
  return { ok: true };
}
export async function me(inst: string, profile: string, role: string) {
  const [who, n, open] = await Promise.all([
    supabaseAdmin.from("user_profiles").select("designation").eq("id", profile).eq("institution_id", inst).maybeSingle(),
    notifications(inst, profile),
    supabaseAdmin.from("medical_visits").select("id", { count: "exact", head: true }).eq("institution_id", inst).eq("status", "In clinic"),
  ]);
  return {
    line: (check(who) as { designation: string | null } | null)?.designation || (role === NURSE ? "School Nurse" : "Counsellor"),
    // what the screens offer; the server checks each again
    can: { clinical: role === NURSE, counsel: role !== NURSE },
    badges: { sick: open.count ?? 0, unread: n.unread },
  };
}

// ═════════════ top bar search: student or incident ═════════════
export async function search(inst: string, raw: unknown) {
  const q = String(raw ?? "").trim().toLowerCase().slice(0, 60);
  if (q.length < 2) return { hits: [] };
  const [people, incidents] = await Promise.all([
    enrolled(inst),
    supabaseAdmin.from("first_aid").select("id, code, student_id, severity, status, incident_date").eq("institution_id", inst).order("incident_date", { ascending: false }).limit(2000),
  ]);
  const K = new Map(people.map((p) => [p.id, p]));
  const link = (href: string, tab: string, text: string) => `${href}?tab=${tab}&q=${encodeURIComponent(text)}`;
  return {
    hits: [
      ...people.filter((p) => `${p.name} ${p.registration_no}`.toLowerCase().includes(q)).slice(0, 8).map((p) => ({ type: "student" as const, id: p.id, title: p.name, subtitle: `${p.class_label} · ${p.registration_no}`, href: link(HREF.records, "profiles", p.registration_no) })),
      ...((check(incidents) ?? []) as { id: string; code: string; student_id: string; severity: string; status: string }[]).filter((i) => `${i.code} ${K.get(i.student_id)?.name ?? ""}`.toLowerCase().includes(q)).slice(0, 8).map((i) => ({ type: "incident" as const, id: i.id, title: `${i.code} · ${K.get(i.student_id)?.name ?? ""}`, subtitle: `${i.severity} · ${i.status}`, href: link(HREF.incidents, "register", i.code) })),
    ],
  };
}

// ═════════════ sent messages ═════════════
export interface Message { guardian_id: string; student_id: string | null; subject: string; body: string | null; channel: string; status: string; created_at: string; guardians: { full_name: string } | { full_name: string }[] | null }
/** One line for each message to a family: both parents of a child are one line, "2 of 2". */
export function groupMessages(rows: Message[], child: (id: string) => string) {
  const g = new Map<string, Message[]>();
  for (const m of rows) { const k = `${m.student_id ?? m.guardian_id}|${m.subject}|${m.body}|${m.created_at.slice(0, 16)}`; g.set(k, [...(g.get(k) ?? []), m]); }
  return [...g.values()].map((list, n) => {
    const first = list[0]!; const delivered = list.filter((m) => ["Delivered", "Read", "Replied"].includes(m.status)).length;
    const name = child(first.student_id ?? "");
    return {
      id: `${n}:${first.created_at}`, sent_at: first.created_at,
      to: list.length === 1 ? one(first.guardians)?.full_name ?? "Parent" : name ? `${name}'s parents` : `${list.length} parents`,
      channel: [...new Set(list.flatMap((m) => m.channel.split(" + ")))].join(" + "),
      message: first.body || first.subject, sent: list.length, delivered,
      status: delivered >= list.length ? "Delivered" : delivered === 0 ? "Not delivered" : "Partly delivered",
    };
  }).sort((a, b) => b.sent_at.localeCompare(a.sent_at));
}
export async function sentMessages(inst: string) {
  const since = dayOf(new Date(Date.now() - 9 * 86400000).toISOString());
  const [rows, people] = await Promise.all([
    supabaseAdmin.from("parent_messages").select("guardian_id, student_id, subject, body, channel, status, created_at, guardians:guardian_id(full_name)").eq("institution_id", inst).eq("direction", "out").gte("sent_on", since).in("subject", Object.values(SUBJECT)).order("created_at", { ascending: false }).limit(5000),
    enrolled(inst),
  ]);
  const K = new Map(people.map((p) => [p.id, p.name]));
  const items = groupMessages((check(rows) ?? []) as unknown as Message[], (id) => K.get(id) ?? "");
  const sent = items.reduce((n, m) => n + m.sent, 0); const delivered = items.reduce((n, m) => n + m.delivered, 0);
  return { items, messages: items.length, recipients: sent, delivered_pct: sent ? Math.round((delivered / sent) * 1000) / 10 : 100, not_delivered: sent - delivered };
}

// ═════════════ settings are read only; a change is asked of the School Admin ═════════════
export async function settingsView(inst: string) {
  const rules = await healthRules(inst);
  return {
    items: [
      { key: "hours", setting: "Medical room hours", value: rules.hours || "Not set", where: "School Timings › Working Days" },
      { key: "alert", setting: "Parent alert", value: "App message, and SMS when set up, when a child visits the medical room", where: "Notification Settings › Trigger Rules" },
      { key: "medicines", setting: "Medicines", value: "Only with parent consent on file", where: "Approval Workflow › Approval Levels" },
      { key: "beds", setting: "Sick room beds", value: `${rules.beds} beds`, where: "School Settings" },
      { key: "notes", setting: "Counselling notes", value: "Counsellor only, unless shared with the school nurse", where: "Fixed privacy rule" },
    ],
  };
}
export async function requestChange(inst: string, profile: string, input: unknown) {
  const i = z.object({ setting: z.string().trim().max(30), change: z.string().trim().min(3, "Say what should change.").max(1000) }).strict().parse(input);
  const item = (await settingsView(inst)).items.find((x) => x.key === i.setting);
  if (!item) throw new HttpError(404, "Unknown setting.");
  const t = await raiseTicket(inst, profile, { category: "Other staff requests", subject: `Change a health setting: ${item.setting}`, details: `Now: ${item.value}\nChanged in: ${item.where}\n\nRequested change: ${i.change}` }, "Staff");
  check(await supabaseAdmin.from("hd_tickets").update({ assigned_name: "School Admin" }).eq("id", t.id).eq("institution_id", inst).select("id"));
  return { code: t.code };
}
