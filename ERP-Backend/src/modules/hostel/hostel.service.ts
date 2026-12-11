import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { openAlerts, alertTitle } from "../school/gate-shared";
import { raiseTicket } from "../teacher/teacher.service";
import * as ho from "../school/hostel.service";
import { groupMessages, type Message } from "../health/health.service";
import { schoolCache } from "../../lib/school-cache";
import { need133 } from "./hostel-rules";
import { addDays, hostelRules, isOverdue, nice, nowHm, raisedAt, today } from "./hostel-rules";
import { SUBJECT } from "./hostel-notify";
import { applications, bedCounts, parentRequests, roomChanges, world } from "./rooms.service";
import { lateBack, openOutings } from "./leave.service";
import { feedback, mealCount } from "./mess.service";
import { allComplaints, byUrgency } from "./complaints.service";

/** The Hostel portal's home: overview, notifications, search, sent messages and settings. */
const BASE = "/hostel";
export const HREF = {
  dashboard: `${BASE}/dashboard/hostel-dashboard`, hostels: `${BASE}/hostels/hostels`, rooms: `${BASE}/rooms/rooms-beds`,
  allocation: `${BASE}/allocation/student-allocation`, mess: `${BASE}/mess/mess`, complaints: `${BASE}/complaints/complaints`, reports: `${BASE}/reports/hostel-reports`,
};
const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

export async function dashboard(inst: string, mods: string[]) {
  const w = await world(inst); const on = today();
  const [asks, comps, meal] = await Promise.all([applications(inst, w), allComplaints(inst), mealCount(inst, mods, w)]);
  const hostels = w.s.hostels.filter((h) => h.status === "Active").map((h) => ({ id: h.id, name: h.name, gender: h.gender ?? "", ...bedCounts(w, new Set(w.s.rooms.filter((r) => r.hostel_id === h.id).map((r) => r.id))) }));
  const open = byUrgency(comps);
  const dinner = meal.meals.find((m) => m.meal === "Dinner")!;
  return {
    date: on, time: nowHm(),
    residents: w.s.allocs.length, away: meal.away,
    free: { total: hostels.reduce((n, h) => n + h.free, 0), by_hostel: hostels.map((h) => ({ name: h.name.split(" ")[0]!, free: h.free })) },
    applications: asks.items.length,
    complaints: { open: open.length, overdue: open.filter((c) => isOverdue(c)).length },
    occupancy: hostels.map((h) => ({ id: h.id, name: h.name, gender: h.gender, occupied: h.occupied, usable: h.usable, pct: h.pct })),
    dinner: { time: dinner.time, day: meal.day, menu: dinner.menu, eating: meal.eating, diets: meal.diets, special: meal.special.length },
    to_act: open.slice(0, 5).map((c) => {
      const k = c.student_id ? w.kids.get(c.student_id) : undefined; const bed = c.student_id ? w.bedOfStudent(c.student_id).bed : "";
      return { id: c.id, code: c.code, issue: c.issue, category: c.category, student: k?.name ?? "", bed: bed || c.room_code, status: c.status, urgent: c.urgent, overdue: isOverdue(c) };
    }),
  };
}

// ═════════════ notifications and the bell ═════════════
export interface Note { key: string; tone: "bad" | "warn" | "info"; mark: string; title: string; note: string; when: string; href: string; read: boolean }
type Item = Omit<Note, "read">;
/** What the school's hostel needs attention for: the same for everyone who signs in, so it is shared for a short time. */
const attention = schoolCache<Item[]>(["hostel", "roster"], 20_000);
async function schoolItems(inst: string): Promise<Item[]> {
  const [w, alerts, comps, out, mess] = await Promise.all([world(inst), openAlerts(inst), allComplaints(inst), openOutings(inst), feedback(inst)]);
  const [apps, asks, changes] = await Promise.all([applications(inst, w), parentRequests(inst, w), roomChanges(inst, w)]);
  const on = today(); const at = nowHm();
  const items: Item[] = [];
  const add = (n: Item) => items.push({ ...n, key: n.key.slice(0, 120) });
  const day = (d: string) => (d.slice(0, 10) === on ? "Today" : d.slice(0, 10) === addDays(on, -1) ? "Yesterday" : nice(d));
  const clock = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" });
  for (const a of alerts) add({ key: `alert:${a.id}`, tone: "bad", mark: "!", title: alertTitle(a), note: a.message, when: "Today", href: `${HREF.dashboard}?tab=notifications` });
  for (const c of byUrgency(comps).filter((x) => x.urgent || isOverdue(x)).slice(0, 10)) add({ key: `hostel-complaint:${c.id}:${isOverdue(c) ? "late" : "new"}`, tone: "bad", mark: "!", title: `${isOverdue(c) ? "Overdue" : "Urgent"}: ${c.issue}`, note: [c.code, c.room_code].filter(Boolean).join(" · "), when: `${day(raisedAt(c))} ${clock(raisedAt(c))}`, href: `${HREF.complaints}?q=${c.code}` });
  for (const r of out.filter((x) => lateBack(x, on, at)).slice(0, 10)) add({ key: `hostel-late:${r.id}`, tone: "bad", mark: "!", title: `${w.kids.get(r.student_id)?.name ?? "A resident"} is not back`, note: `Due ${nice(r.back_on!)} ${r.back_by}`.trim(), when: day(r.back_on!), href: `${HREF.allocation}?tab=residents&q=${encodeURIComponent(w.kids.get(r.student_id)?.name ?? "")}` });
  const newest = (list: string[]) => day([...list].sort().at(-1) ?? on);
  if (apps.items.length) add({ key: `hostel-applications:${apps.items.map((a) => a.code).join(",")}`, tone: "warn", mark: "A", title: `${plural(apps.items.length, "hostel application")} waiting`, note: "Allocate beds", when: newest(apps.items.map((a) => a.applied_on)), href: `${HREF.allocation}?tab=applications` });
  if (asks.items.length) add({ key: `hostel-parent:${asks.items.map((r) => r.code).join(",")}`, tone: "warn", mark: "P", title: `${plural(asks.items.length, "parent app request")} waiting`, note: "Approve or decline", when: newest(asks.items.map((r) => r.sent_on)), href: `${HREF.allocation}?tab=parent-app` });
  if (changes.items.length) add({ key: `hostel-changes:${changes.items.map((r) => r.id.slice(0, 8)).join(",")}`, tone: "info", mark: "R", title: `${plural(changes.items.length, "room change request")}`, note: "Move or reject", when: "", href: `${HREF.allocation}?tab=changes` });
  const away = out.filter((x) => x.status === "Out" && x.kind === "Home leave");
  if (away.length) { const back = away.map((a) => `${a.back_on ?? ""} ${a.back_by}`.trim()).filter(Boolean).sort().at(-1); add({ key: `hostel-away:${away.map((a) => a.id.slice(0, 8)).join(",")}`, tone: "info", mark: "L", title: `${plural(away.length, "resident")} on home leave`, note: back ? `Back by ${nice(back.slice(0, 10))} ${back.slice(11)}`.trim() : "", when: "Today", href: `${HREF.allocation}?tab=residents` }); }
  const low = mess.ratings.filter((r) => r.average !== null && r.average < 4).sort((a, b) => a.average! - b.average!)[0];
  if (low) add({ key: `hostel-rating:${low.meal}:${low.average}`, tone: "warn", mark: "M", title: `${low.meal} rated ${low.average} this week`, note: mess.comments.find((c) => c.meal === low.meal)?.comment ?? "", when: "", href: `${HREF.mess}?tab=feedback` });
  return items;
}
export async function notifications(inst: string, profile: string): Promise<{ items: Note[]; unread: number }> {
  const [base, tickets, reads] = await Promise.all([
    attention.get(inst, () => schoolItems(inst)),
    supabaseAdmin.from("hd_tickets").select("id, code, subject").eq("institution_id", inst).eq("created_by", profile).eq("status", "Waiting on you").limit(20),
    supabaseAdmin.from("staff_notification_reads").select("key").eq("profile_id", profile).limit(5000),
  ]);
  const R = new Set(((check(reads) ?? []) as { key: string }[]).map((r) => r.key));
  const items: Note[] = base.map((n) => ({ ...n, read: R.has(n.key) }));
  for (const t of (check(tickets) ?? []) as { id: string; code: string; subject: string }[]) { const key = `hd:${t.id}`; items.push({ key, tone: "warn", mark: "?", title: `${t.code} is waiting on you`, note: t.subject, when: "", href: `${BASE}/dashboard/help-desk?tab=my-requests`, read: R.has(key) }); }
  return { items, unread: items.filter((n) => !n.read).length };
}
export async function markRead(inst: string, profile: string, input: unknown) {
  const { keys } = z.object({ keys: z.array(z.string().max(120)).max(200).optional() }).strict().parse(input ?? {});
  const list = keys?.length ? keys : (await notifications(inst, profile)).items.map((n) => n.key);
  if (list.length) check(await supabaseAdmin.from("staff_notification_reads").upsert(list.map((key) => ({ profile_id: profile, key })), { onConflict: "profile_id,key" }).select("key"));
  return { ok: true };
}
export async function me(inst: string, profile: string) {
  await need133();
  const [who, n, open] = await Promise.all([
    supabaseAdmin.from("user_profiles").select("designation").eq("id", profile).eq("institution_id", inst).maybeSingle(),
    notifications(inst, profile),
    supabaseAdmin.from("hostel_complaints").select("id", { count: "exact", head: true }).eq("institution_id", inst).eq("status", "Open"),
  ]);
  return {
    line: (check(who) as { designation: string | null } | null)?.designation || "Hostel Warden",
    // the sidebar count: complaints not yet assigned to anyone
    badges: { complaints: open.count ?? 0, unread: n.unread },
  };
}

// ═════════════ top bar search: resident, room or complaint ═════════════
export async function search(inst: string, raw: unknown) {
  const q = String(raw ?? "").trim().toLowerCase().slice(0, 60);
  if (q.length < 2) return { hits: [] };
  const [w, comps] = await Promise.all([world(inst), allComplaints(inst)]);
  const link = (href: string, tab: string, text: string) => `${href}?${tab ? `tab=${tab}&` : ""}q=${encodeURIComponent(text)}`;
  return {
    hits: [
      ...w.s.allocs.flatMap((a) => { const k = w.kids.get(a.student_id); const at = w.place(a.bed_id); return k && `${k.name} ${k.registration_no} ${at.bed}`.toLowerCase().includes(q) ? [{ type: "resident" as const, id: a.id, title: k.name, subtitle: `${k.class_label} · ${at.bed} · ${at.hostel}`, href: link(HREF.allocation, "residents", k.name) }] : []; }).slice(0, 8),
      ...w.s.rooms.filter((r) => r.code.toLowerCase().includes(q)).slice(0, 8).map((r) => ({ type: "room" as const, id: r.id, title: r.code, subtitle: [w.hostels.get(r.hostel_id)?.name, r.room_type, ho.roomStatus(w.s, r)].filter(Boolean).join(" · "), href: link(HREF.rooms, "rooms", r.code) })),
      ...comps.filter((c) => `${c.code} ${c.issue} ${c.room_code}`.toLowerCase().includes(q)).slice(0, 8).map((c) => ({ type: "complaint" as const, id: c.id, title: `${c.code} · ${c.issue}`, subtitle: [c.room_code, c.status].filter(Boolean).join(" · "), href: link(HREF.complaints, "", c.code) })),
    ],
  };
}

// ═════════════ sent messages ═════════════
export async function sentMessages(inst: string) {
  const since = addDays(today(), -9);
  const [rows, w] = await Promise.all([
    supabaseAdmin.from("parent_messages").select("guardian_id, student_id, subject, body, channel, status, created_at, guardians:guardian_id(full_name)").eq("institution_id", inst).eq("direction", "out").gte("sent_on", since).in("subject", Object.values(SUBJECT)).order("created_at", { ascending: false }).limit(5000),
    world(inst),
  ]);
  const items = groupMessages((check(rows) ?? []) as unknown as Message[], (id) => w.kids.get(id)?.name ?? "");
  const sent = items.reduce((n, m) => n + m.sent, 0); const delivered = items.reduce((n, m) => n + m.delivered, 0);
  return { items, messages: items.length, recipients: sent, delivered_pct: sent ? Math.round((delivered / sent) * 1000) / 10 : 100, not_delivered: sent - delivered };
}

// ═════════════ settings are read only; a change is asked of the School Admin ═════════════
export async function settingsView(inst: string) {
  const r = await hostelRules(inst);
  return {
    items: [
      { key: "roll", setting: "Night roll call", value: r.roll_call, where: "Hostel › Hostel Attendance" },
      { key: "outings", setting: "Outings", value: `${r.outing_days} ${r.outing_from} – ${r.outing_to} with parent consent`, where: "Hostel › Hostel Attendance" },
      { key: "fees", setting: "Hostel fee and mess", value: r.mess_billing ? "Billed by Fee & Finance" : "Hostel fee billed by Fee & Finance · monthly mess billing is off", where: "Fee Settings › Fee Rules" },
      { key: "dinner", setting: "Dinner time", value: r.dinner_time, where: "Hostel › Hostel Attendance" },
      { key: "alerts", setting: "Parent messages", value: "App message, and SMS when set up, for bed, outing and return", where: "Notification Settings › Trigger Rules" },
    ],
  };
}
export async function requestChange(inst: string, profile: string, input: unknown) {
  const i = z.object({ setting: z.string().trim().max(30), change: z.string().trim().min(3, "Say what should change.").max(1000) }).strict().parse(input);
  const item = (await settingsView(inst)).items.find((x) => x.key === i.setting);
  if (!item) throw new HttpError(404, "Unknown setting.");
  const t = await raiseTicket(inst, profile, { category: "Other staff requests", subject: `Change a hostel setting: ${item.setting}`, details: `Now: ${item.value}\nChanged in: ${item.where}\n\nRequested change: ${i.change}` }, "Staff");
  check(await supabaseAdmin.from("hd_tickets").update({ assigned_name: "School Admin" }).eq("id", t.id).eq("institution_id", inst).select("id"));
  return { code: t.code };
}
