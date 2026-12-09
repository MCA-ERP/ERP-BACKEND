import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { alertTitle, openAlerts } from "./gate-shared";
import { safeSearch } from "../../lib/query";
import { listSchoolAnnouncements } from "../admin/communication.service";

/** The School Admin top bar: one search box and the bell. Everything is scoped to the caller's own school. */
export async function search(inst: string, raw: unknown, canStudents: boolean, canStaff: boolean) {
  const q = safeSearch(raw);
  if (q.length < 2) return { hits: [] };
  const like = `%${q}%`;
  const [stu, staff] = await Promise.all([
    canStudents
      ? supabaseAdmin.from("students").select("id, registration_no, first_name, last_name").eq("institution_id", inst).or(`first_name.ilike.${like},last_name.ilike.${like},registration_no.ilike.${like}`).limit(6)
      : Promise.resolve({ data: [], error: null }),
    canStaff
      ? supabaseAdmin.from("user_profiles").select("id, first_name, last_name, email, designation, roles:role_id(display_name)").eq("institution_id", inst).or(`first_name.ilike.${like},last_name.ilike.${like},email.ilike.${like}`).limit(6)
      : Promise.resolve({ data: [], error: null }),
  ]);
  type S = { id: string; registration_no: string | null; first_name: string | null; last_name: string | null };
  type P = { id: string; first_name: string | null; last_name: string | null; email: string | null; designation: string | null; roles: { display_name: string } | { display_name: string }[] | null };
  const name = (x: { first_name: string | null; last_name: string | null }) => [x.first_name, x.last_name].filter(Boolean).join(" ").trim();
  const hits = [
    ...(check(stu) as unknown as S[]).map((s) => ({ type: "student" as const, id: s.id, title: name(s) || s.registration_no || "Student", subtitle: s.registration_no ? `Admission no. ${s.registration_no}` : "Student" })),
    ...(check(staff) as unknown as P[]).map((p) => {
      const role = Array.isArray(p.roles) ? p.roles[0] : p.roles;
      return { type: "staff" as const, id: p.id, title: name(p) || p.email || "Staff", subtitle: [p.designation || role?.display_name, p.email].filter(Boolean).join(" · ") };
    }),
  ];
  return { hits };
}

interface Alert { key: string; severity: "critical" | "warning" | "info"; title: string; detail: string; count: number; href: string }

// each kind of parent request: its tab under Parents → Parent Requests, and how the bell names one and many
const PARENT_REQUESTS: { key: string; tab: string; one: string; many: string; detail: string }[] = [
  { key: "link", tab: "other-requests", one: "request to link a child", many: "requests to link a child", detail: "Check and approve, then link the student in Family Mapping" },
  { key: "leave", tab: "leave-requests", one: "parent leave request", many: "parent leave requests", detail: "Approve or reject" },
  { key: "correction", tab: "profile-corrections", one: "profile correction request", many: "profile correction requests", detail: "Approve or reject" },
  { key: "mobile", tab: "mobile-number-changes", one: "mobile number change", many: "mobile number changes", detail: "Verify the new number, then approve" },
  { key: "other", tab: "other-requests", one: "other parent request", many: "other parent requests", detail: "Approve or reject" },
  { key: "app", tab: "from-the-apps", one: "request from the parent app", many: "requests from the parent app", detail: "Approve or decline" },
];

/** For a school on trial, from 15 days before it ends. */
export async function trialNotice(inst: string, now = new Date()): Promise<Alert | null> {
  const s = (await supabaseAdmin.from("platform_school_overview").select("status, trial_ends_on").eq("id", inst).maybeSingle()).data as { status: string; trial_ends_on: string | null } | null;
  if (s?.status !== "Trial" || !s.trial_ends_on) return null;
  const today = new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10); // India time
  const days = Math.round((Date.parse(s.trial_ends_on) - Date.parse(today)) / 86_400_000);
  if (days > 15) return null;
  const title = days < 0 ? "Your free trial has ended" : days === 0 ? "Your free trial ends today" : `Your free trial ends in ${days} day${days === 1 ? "" : "s"}`;
  return { key: "trial", severity: days <= 3 ? "critical" : "warning", title, detail: "Choose a paid plan to keep using the portal", count: 1, href: "/school/billing" };
}

/** What needs the school's attention, worked out from live data so an item disappears once it is dealt with. */
export async function notifications(inst: string, admin: boolean, parentDesk: boolean) {
  const alerts: Alert[] = [];
  const [ann, staffLeave, studentLeave, parentRows] = await Promise.all([
    listSchoolAnnouncements(inst).catch(() => [] as unknown[]),
    admin ? supabaseAdmin.from("leave_requests").select("id", { count: "exact", head: true }).eq("institution_id", inst).eq("status", "Pending") : Promise.resolve({ count: 0 }),
    admin ? supabaseAdmin.from("student_leaves").select("id", { count: "exact", head: true }).eq("institution_id", inst).eq("status", "Pending") : Promise.resolve({ count: 0 }),
    parentDesk ? supabaseAdmin.from("parent_requests").select("kind, req_type").eq("institution_id", inst).in("status", ["Pending", "Code sent", "Number verified", "Sent"]).limit(1000) : Promise.resolve({ data: [], error: null }),
  ]);
  if (admin) {
    const trial = await trialNotice(inst);
    if (trial) alerts.push(trial);
  }
  for (const a of await openAlerts(inst)) alerts.push({ key: `alert-${a.id}`, severity: "warning", title: alertTitle(a), detail: a.message, count: 1, href: "/school/visitors/emergency-register" });
  const unread = (ann as { read?: boolean; title?: string }[]).filter((a) => !a.read);
  if (unread.length) alerts.push({ key: "announcements", severity: "info", title: unread.length === 1 ? "New announcement" : `${unread.length} new announcements`, detail: unread[0].title ?? "From the platform team", count: unread.length, href: "/school" });
  const sl = (staffLeave as { count: number | null }).count ?? 0;
  if (sl) alerts.push({ key: "staff-leave", severity: "warning", title: `${sl} staff leave ${sl === 1 ? "request" : "requests"} waiting`, detail: "Waiting for the Principal's decision", count: sl, href: "/school/hr/leave-management?tab=approvals" });
  const stl = (studentLeave as { count: number | null }).count ?? 0;
  if (stl) alerts.push({ key: "student-leave", severity: "warning", title: `${stl} student leave ${stl === 1 ? "request" : "requests"} waiting`, detail: "Approve or reject", count: stl, href: "/school/attendance/leave-management?tab=leave-approval" });
  const waiting = (check(parentRows) ?? []) as { kind: string; req_type: string | null }[];
  for (const p of PARENT_REQUESTS) {
    const n = waiting.filter((r) => (r.kind === "other" && r.req_type === "Link child" ? "link" : r.kind) === p.key).length;
    if (n) alerts.push({ key: `parent-${p.key}`, severity: "warning", title: `${n} ${n === 1 ? p.one : p.many} waiting`, detail: p.detail, count: n, href: `/school/parents/parent-requests?tab=${p.tab}` });
  }
  return { alerts, total: alerts.reduce((n, a) => n + a.count, 0) };
}
