import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { raiseTicket } from "../teacher/teacher.service";
import { roster } from "../school/student-mgmt.service";
import { alertTitle, gateNow, gateToday, openAlerts, soft } from "../school/gate-shared";
import { STAFF_LATE_AFTER, gateLog, headCount, lateRows, staffDay } from "./gate-movement.service";
import { BADGES, OVERSTAY_MIN, expectedToday, inCampus, rows, shown } from "./gate-visitors.service";
import { passes, pickupRequests, stillShown } from "./gate-passes.service";

/** The gate dashboard, bell, settings, messages and reports of the Visitor & Security portal. */
const uid = z.string().uuid("Invalid id.");
const nice = (d: string) => new Date(d + "T00:00:00Z").toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });
const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const BASE = "/gate";
const VISITORS = `${BASE}/visitors/visitors`;
const PASSES = `${BASE}/passes/gate-passes`;

// ═════════════ dashboard ═════════════
export async function dashboard(inst: string) {
  const today = gateToday();
  const [visit, expected, list, head] = await Promise.all([inCampus(inst), expectedToday(inst), passes(inst, ["Student", "Staff", "Material"]), headCount(inst)]);
  const open = list.filter((p) => stillShown(p, today));
  const left = list.filter((p) => p.for_kind === "Student" && p.pass_date === today && p.status === "Left").length;
  return {
    date: today, time: gateNow(),
    inside: visit.in_campus, overstaying: visit.overstaying, today: visit.today, expected: expected.length,
    waiting: open.filter((p) => p.status === "Pending approval").length, left_early: left,
    // the same head count as Movement > On Campus Now
    on_campus: head.total,
    attendance_marked: head.students + head.staff > 0,
    visitors: visit.items,
    coming: [
      ...expected.map((e) => ({ key: `v:${e.id}`, kind: "visitor" as const, title: e.name, tag: e.time, sub: [e.purpose, e.meeting && `meeting ${e.meeting}`].filter(Boolean).join(" · "), status: "Expected", mark: "" })),
      ...open.filter((p) => p.for_kind !== "Material" && (["Pending approval", "Expected"].includes(p.status) || (p.for_kind === "Staff" && p.status === "Left"))).map((p) => ({
        key: `p:${p.id}`, kind: p.for_kind, title: p.name, tag: p.for_kind === "Student" ? "gate pass" : p.reason,
        sub: p.for_kind === "Student" ? [p.details || p.reason, p.collector_name && `with ${p.collector_name}`].filter(Boolean).join(" · ") : [p.code, p.return_by && `back by ${p.return_by}`].filter(Boolean).join(" · "),
        status: p.status === "Left" ? "Out" : p.status, mark: p.for_kind[0],
      })),
    ],
  };
}

// ═════════════ notifications ═════════════
export interface Note { key: string; tone: "bad" | "warn" | "info"; mark: string; title: string; note: string; when: string; href: string; read: boolean }
/** A staff member out past the time they said they would be back. */
export const staffOverdue = (p: { for_kind: string; status: string; return_by: string | null; pass_date: string }, today: string, now: string) =>
  p.for_kind === "Staff" && p.status === "Left" && !!p.return_by && (p.pass_date < today || (p.pass_date === today && now > p.return_by));

export async function notifications(inst: string, profile: string): Promise<{ items: Note[]; unread: number }> {
  const today = gateToday(); const now = gateNow();
  const [visit, list, requests, watch, alerts, reads] = await Promise.all([
    inCampus(inst), passes(inst, ["Student", "Staff", "Material"]), pickupRequests(inst),
    supabaseAdmin.from("gate_watchlist").select("id, name, status, decided_at").eq("institution_id", inst).not("decided_at", "is", null).gte("decided_at", new Date(Date.now() - 7 * 86400000).toISOString()).limit(50),
    openAlerts(inst),
    supabaseAdmin.from("staff_notification_reads").select("key").eq("profile_id", profile).limit(5000),
  ]);
  const R = new Set(((check(reads) ?? []) as { key: string }[]).map((x) => x.key));
  const items: Note[] = [];
  const add = (n: Omit<Note, "read">) => items.push({ ...n, key: n.key.slice(0, 120), read: R.has(n.key.slice(0, 120)) });
  for (const a of alerts) add({ key: `alert:${a.id}`, tone: "bad", mark: "!", title: alertTitle(a), note: a.message, when: "Today", href: `${BASE}/emergency/emergency?tab=alerts` });
  for (const v of visit.items.filter((x) => x.overstaying)) add({ key: `gate-over:${v.id}`, tone: "bad", mark: "!", title: "Visitor overstaying", note: `${v.name} · in since ${v.visit_date === today ? "" : `${nice(v.visit_date)} `}${v.in_time}`, when: v.visit_date === today ? `Today ${v.in_time}` : nice(v.visit_date), href: `${VISITORS}?tab=in-campus` });
  const open = list.filter((p) => stillShown(p, today));
  for (const p of open.filter((x) => x.status === "Pending approval")) add({ key: `gate-wait:${p.id}`, tone: "warn", mark: p.for_kind[0], title: `${p.for_kind} gate pass waiting`, note: `${p.code} · ${p.for_kind === "Student" ? "needs class teacher's approval" : "needs the Principal's or Vice Principal's approval"}`, when: p.pass_date === today ? `Today ${p.requested_at ?? ""}`.trim() : nice(p.pass_date), href: `${PASSES}?tab=${p.for_kind.toLowerCase()}-passes` });
  for (const p of open.filter((x) => x.for_kind === "Student" && x.status === "Expected")) add({ key: `gate-ok:${p.id}`, tone: "info", mark: "S", title: `${p.name} may leave`, note: `${p.code} · approved · with ${p.collector_name || p.picked_up_by || "the listed adult"}`, when: "Today", href: `${PASSES}?tab=student-passes` });
  for (const p of open.filter((x) => staffOverdue(x, today, now))) add({ key: `gate-late:${p.id}`, tone: "warn", mark: "T", title: "Staff gate pass overdue", note: `${p.code} · back by ${p.return_by}`, when: p.pass_date === today ? `Today ${p.return_by}` : nice(p.pass_date), href: `${PASSES}?tab=staff-passes` });
  for (const r of requests.items.filter((x) => x.due)) add({ key: `gate-req:${r.id}`, tone: "warn", mark: "P", title: `Pickup request · ${r.student}`, note: [r.date && `${nice(r.date)} ${r.time}`, r.collector].filter(Boolean).join(" · "), when: nice(r.raised_on), href: `${PASSES}?tab=pickup-requests` });
  for (const w of soft<{ id: string; name: string; status: string; decided_at: string }>(watch)) add({ key: `gate-watch:${w.id}:${w.status}`, tone: "info", mark: "W", title: w.status === "Watch list" ? `${w.name} added to the watch list` : `${w.name} not added to the watch list`, note: "Principal's decision", when: nice(w.decided_at.slice(0, 10)), href: `${VISITORS}?tab=watch-list` });
  for (const p of open.filter((x) => x.for_kind === "Material" && x.returnable && x.status === "Left")) add({ key: `gate-mat:${p.id}`, tone: p.back_on && p.back_on < today ? "warn" : "info", mark: "M", title: `${p.items} · out`, note: p.back_on ? `Due back ${nice(p.back_on)}` : p.code, when: nice(p.pass_date), href: `${PASSES}?tab=material-passes` });
  return { items, unread: items.filter((n) => !n.read).length };
}
export async function markRead(inst: string, profile: string, input: unknown) {
  const { keys } = z.object({ keys: z.array(z.string().max(120)).max(200).optional() }).strict().parse(input ?? {});
  const list = keys?.length ? keys : (await notifications(inst, profile)).items.map((n) => n.key);
  if (list.length) check(await supabaseAdmin.from("staff_notification_reads").upsert(list.map((key) => ({ profile_id: profile, key })), { onConflict: "profile_id,key" }).select("key"));
  return { ok: true };
}

export async function me(inst: string, profile: string) {
  const [who, n, inside] = await Promise.all([
    supabaseAdmin.from("user_profiles").select("first_name, last_name, designation").eq("id", profile).eq("institution_id", inst).maybeSingle(),
    notifications(inst, profile), rows(inst, { status: "Checked in" }),
  ]);
  const w = check(who) as { first_name: string; last_name: string; designation: string | null } | null;
  return { name: w ? `${w.first_name} ${w.last_name}`.replace(/ -$/, "").trim() : "", line: w?.designation || "Front Office & Security", badges: { visitors: inside.length, unread: n.unread } };
}

export async function search(inst: string, raw: unknown) {
  const q = String(raw ?? "").trim().toLowerCase().slice(0, 60);
  if (q.length < 2) return { hits: [] };
  const [all, ro] = await Promise.all([rows(inst), roster(inst)]);
  const digits = q.replace(/\D/g, "");
  const seen = new Set<string>();
  const visitors = all.filter((v) => v.name.toLowerCase().includes(q) || (digits.length >= 4 && v.mobile.replace(/\D/g, "").includes(digits)))
    .filter((v) => { const k = `${v.name.toLowerCase()}|${v.mobile}`; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 8);
  return {
    hits: [
      ...visitors.map((v) => { const s = shown(v); return { type: "visitor" as const, id: v.id, title: v.name, subtitle: [v.mobile, v.status === "Checked in" ? `inside${s.badge ? ` · ${s.badge}` : ""}` : `last visit ${nice(v.visit_date)}`].filter(Boolean).join(" · "), href: `${VISITORS}?tab=${v.status === "Checked in" ? "in-campus" : "visitor-register"}&q=${encodeURIComponent(v.name)}` }; }),
      ...ro.items.filter((s) => `${s.name} ${s.registration_no}`.toLowerCase().includes(q)).slice(0, 8).map((s) => ({ type: "student" as const, id: s.id, title: s.name, subtitle: `${s.class_label} · ${s.registration_no}`, href: `${PASSES}?tab=student-passes&student=${s.id}` })),
    ],
  };
}

// ═════════════ settings (the School Admin changes them) ═════════════
export async function settingsView(inst: string) {
  const [att, p] = await Promise.all([
    supabaseAdmin.from("att_settings").select("late_after").eq("institution_id", inst).maybeSingle(),
    supabaseAdmin.from("tt_periods").select("starts, ends").eq("institution_id", inst).limit(100),
  ]);
  const late = (check(att) as { late_after: string } | null)?.late_after?.slice(0, 5) ?? "08:15";
  const P = check(p) as { starts: string; ends: string }[];
  const hours = P.length ? `${P.map((x) => x.starts.slice(0, 5)).sort()[0]} – ${P.map((x) => x.ends.slice(0, 5)).sort().pop()}` : "Not set";
  return {
    items: [
      { key: "late", setting: "Late after", value: `${late} bell`, where: "Attendance Settings › Attendance Rules" },
      { key: "hours", setting: "School hours", value: hours, where: "Timetable › Periods" },
      { key: "id", setting: "Visitor ID", value: "Photo ID at entry · only the last 4 digits are kept", where: "Fixed gate rule" },
      { key: "stafflate", setting: "Staff arrival", value: `Late after ${STAFF_LATE_AFTER}`, where: "Fixed gate rule" },
      { key: "badges", setting: "Visitor badges", value: `${BADGES} badges · overstaying after ${OVERSTAY_MIN / 60} hours`, where: "Fixed gate rule" },
      { key: "pickup", setting: "Student pickup", value: "Listed adults, or a code to the parent · class teacher approves", where: "Students › Guardians (who may pick up)" },
      { key: "watch", setting: "Watch list", value: "The Principal approves every entry", where: "Fixed gate rule" },
    ],
  };
}
export async function requestChange(inst: string, profile: string, input: unknown) {
  const i = z.object({ setting: z.string().trim().max(30), change: z.string().trim().min(3, "Say what should change.").max(1000) }).strict().parse(input);
  const item = (await settingsView(inst)).items.find((x) => x.key === i.setting);
  if (!item) throw new HttpError(404, "Unknown setting.");
  const t = await raiseTicket(inst, profile, { category: "Other staff requests", subject: `Change a gate setting: ${item.setting}`, details: `Now: ${item.value}\nChanged in: ${item.where}\n\nRequested change: ${i.change}` }, "Staff");
  check(await supabaseAdmin.from("hd_tickets").update({ assigned_name: "School Admin" }).eq("id", t.id).eq("institution_id", inst).select("id"));
  return { code: t.code };
}

// ═════════════ sent messages ═════════════
type Msg = { sent_on: string; created_at: string; subject: string; body: string | null; channel: string; status: string; student_id: string | null; g: { full_name: string } | { full_name: string }[] | null };
export interface Sent { id: string; sent_at: string; to: string; channel: string; message: string; sent: number; delivered: number; status: string }
const state = (delivered: number, sent: number) => (delivered >= sent ? "Delivered" : delivered === 0 ? "Not delivered" : "Partly delivered");
export async function sentMessages(inst: string) {
  const since = new Date(Date.now() - 9 * 86400000).toISOString().slice(0, 10);
  const [m, o] = await Promise.all([
    supabaseAdmin.from("parent_messages").select("sent_on, created_at, subject, body, channel, status, student_id, g:guardian_id(full_name)").eq("institution_id", inst).eq("direction", "out").gte("sent_on", since).or("subject.ilike.Gate %").order("created_at", { ascending: false }).limit(5000),
    supabaseAdmin.from("gate_otps").select("id, created_at, channel, delivered, collector_name, g:guardian_id(full_name), s:student_id(first_name, last_name)").eq("institution_id", inst).gte("created_at", `${since}T00:00:00+05:30`).order("created_at", { ascending: false }).limit(2000),
  ]);
  const one = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? v[0] ?? null : v ?? null);
  const grouped = new Map<string, Sent>();
  for (const x of check(m) as unknown as Msg[]) {
    const k = `${x.sent_on}|${x.subject}|${x.body ?? ""}`;
    const name = one(x.g)?.full_name ?? "Parent"; const ok = ["Delivered", "Read", "Replied"].includes(x.status) ? 1 : 0;
    const had = grouped.get(k);
    if (had) { had.sent++; had.delivered += ok; had.to = had.sent > 3 ? `${had.sent} parents` : had.to.includes(name) ? had.to : `${had.to}, ${name}`; had.status = state(had.delivered, had.sent); }
    else grouped.set(k, { id: k, sent_at: x.created_at, to: name, channel: x.channel, message: x.body || x.subject, sent: 1, delivered: ok, status: state(ok, 1) });
  }
  // pickup codes: who got one and how, never the code itself
  const codes: Sent[] = soft<{ id: string; created_at: string; channel: string; delivered: boolean; collector_name: string; g: { full_name: string } | { full_name: string }[] | null; s: { first_name: string; last_name: string } | { first_name: string; last_name: string }[] | null }>(o).map((x) => {
    const s = one(x.s);
    return { id: x.id, sent_at: x.created_at, to: one(x.g)?.full_name ?? "Parent", channel: x.channel || "—", message: `Pickup code for ${x.collector_name} to collect ${s ? `${s.first_name} ${s.last_name}`.trim() : "a student"}`, sent: 1, delivered: x.delivered ? 1 : 0, status: x.delivered ? "Delivered" : "Not delivered" };
  });
  const items = [...grouped.values(), ...codes].sort((a, b) => b.sent_at.localeCompare(a.sent_at));
  const sent = items.reduce((n, x) => n + x.sent, 0); const delivered = items.reduce((n, x) => n + x.delivered, 0);
  return { items, messages: items.length, recipients: sent, delivered_pct: sent ? Math.round((delivered / sent) * 1000) / 10 : 100, not_delivered: sent - delivered };
}

// ═════════════ reports ═════════════
const dayBefore = (d: string, n: number) => new Date(Date.parse(d + "T00:00:00Z") - n * 86400000).toISOString().slice(0, 10);
/** Visits per day (oldest first), why people came and the average stay of those who have left. */
export function visitStats(visits: { visit_date: string; purpose: string; in_time: string | null; out_time: string | null }[], today: string, days: number) {
  const came = visits.filter((v) => !!v.in_time && v.visit_date <= today && v.visit_date >= dayBefore(today, days - 1));
  const per = Array.from({ length: days }, (_, k) => { const date = dayBefore(today, days - 1 - k); return { date, visits: came.filter((v) => v.visit_date === date).length }; });
  const why = new Map<string, number>(); for (const v of came) why.set(v.purpose, (why.get(v.purpose) ?? 0) + 1);
  const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const stays = came.filter((v) => v.out_time && v.out_time >= v.in_time!).map((v) => mins(v.out_time!) - mins(v.in_time!));
  return { total: came.length, per, purposes: [...why].map(([purpose, n]) => ({ purpose, visits: n })).sort((a, b) => b.visits - a.visits), average_min: stays.length ? Math.round(stays.reduce((n, x) => n + x, 0) / stays.length) : 0 };
}
export async function reports(inst: string, raw: unknown) {
  const days = z.enum(["7", "30", "90"]).default("7").parse(typeof raw === "string" ? raw : undefined);
  const n = Number(days); const today = gateToday(); const from = dayBefore(today, n - 1);
  const [all, list, log, staff, late, ro] = await Promise.all([rows(inst), passes(inst, ["Student", "Staff", "Material"]), gateLog(inst), staffDay(inst), lateRows(inst, from), roster(inst)]);
  const K = new Map(ro.items.map((x) => [x.id, x]));
  const visits = all.filter((v) => !!v.in_time && v.visit_date >= from && v.visit_date <= today);
  return {
    date: today, time: gateNow(), days: n,
    ...visitStats(all, today, n),
    student_today: list.filter((p) => p.for_kind === "Student" && p.pass_date === today).length,
    staff_today: list.filter((p) => p.for_kind === "Staff" && p.pass_date === today).length,
    visits: visits.map(shown),
    passes: list.filter((p) => p.pass_date >= from),
    late: late.map((l) => ({ date: l.late_date, student: K.get(l.student_id)?.name ?? "", class_label: K.get(l.student_id)?.class_label ?? "", arrived_at: l.arrived_at, late_min: l.late_min, reason: l.reason })),
    staff: staff.items,
    log: log.items,
  };
}
