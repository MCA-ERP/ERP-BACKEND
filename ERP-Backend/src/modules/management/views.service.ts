import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { initials, member, pick, type Group, type Member } from "./access";
import { pageOf, type Page } from "./roles";
import { facts, gather, one, pct, rows, sum, today, type Facts, type Row } from "./facts";

/** The management pages that only read. Every figure is a total over the member schools in the signed-in person's group. */
type A = Facts[keyof Facts];
const add = <K extends keyof Facts>(list: Row[], key: K, field: (v: NonNullable<Facts[K]>) => number): number | null => {
  const have = list.map((r) => r.f[key] as A).filter((v) => v !== null && v !== undefined) as NonNullable<Facts[K]>[];
  return have.length ? sum(have, field) : null;
};
const lakh = (n: number) => (n >= 10_000_000 ? `₹${(n / 10_000_000).toFixed(2)} Cr` : n >= 100_000 ? `₹${(n / 100_000).toFixed(1).replace(/\.0$/, "")}L` : `₹${n.toLocaleString("en-IN")}`);
const plural = (n: number, word: string, many = `${word}s`) => `${n.toLocaleString("en-IN")} ${n === 1 ? word : many}`;
const names = (list: Row[], all: number) => (list.length === all && all > 1 ? (all === 2 ? "Both" : "All") : list.map((r) => r.m.label).join(", "));
const rate = (f: Facts["fees"]) => (f ? pct(f.collected, f.collected + f.owe_now) : null);
const passRate = (f: Facts) => (f.exam ? pct(f.exam.passed, f.exam.sat) : null);

// ═════════════ what needs attention ═════════════
export interface Alert { key: string; area: string; what: string; branch: string; status: "Action needed" | "Watch"; href: string }

export interface Cert { id: string; institution_id: string; school: string; what: string; details: string; valid_until: string | null; status: "Valid" | "Renewal due" | "Expiring" | "Expired"; assignee: string }
export function certStatus(until: string | null, now = today()): Cert["status"] {
  if (!until) return "Valid";
  const days = Math.round((Date.parse(until) - Date.parse(now)) / 86_400_000);
  return days < 0 ? "Expired" : days <= 60 ? "Expiring" : days <= 180 ? "Renewal due" : "Valid";
}
export async function certificates(group: Group, list: Member[]): Promise<Cert[]> {
  const ids = list.map((m) => m.id);
  const [docs, who] = await Promise.all([
    rows<{ id: string; institution_id: string; doc_type: string; number: string | null; issued_by: string | null; expiry_date: string | null }>((a, b) => supabaseAdmin.from("school_documents").select("id, institution_id, doc_type, number, issued_by, expiry_date").in("institution_id", ids).neq("status", "rejected").order("expiry_date").range(a, b)),
    supabaseAdmin.from("edu_assignments").select("document_id, assignee_name").eq("group_id", group.id).in("institution_id", ids),
  ]);
  const A = new Map((check(who) as { document_id: string; assignee_name: string }[]).map((x) => [x.document_id, x.assignee_name]));
  return docs.map((d) => ({ id: d.id, institution_id: d.institution_id, school: list.find((m) => m.id === d.institution_id)?.label ?? "", what: d.doc_type, details: [d.number, d.issued_by].filter(Boolean).join(" · "), valid_until: d.expiry_date, status: certStatus(d.expiry_date), assignee: A.get(d.id) ?? "" }));
}

export function alertsFrom(list: Row[], certs: Cert[], total: number): Alert[] {
  const out: Alert[] = [];
  const where = (f: (r: Row) => boolean) => list.filter(f);
  const push = (key: string, area: string, status: Alert["status"], hit: Row[], what: string, href: string) => { if (hit.length) out.push({ key, area, what, branch: names(hit, total), status, href }); };
  const over = where((r) => (r.f.fees?.overdue_students ?? 0) > 0);
  push("fees", "Fees", "Action needed", over, `${plural(sum(over, (r) => r.f.fees!.overdue_students), "student")} overdue · ${lakh(sum(over, (r) => r.f.fees!.overdue))} outstanding`, "/management/finance/finance");
  const ap = where((r) => r.f.approvals > 0);
  push("approvals", "Approvals", "Watch", ap, `${plural(sum(ap, (r) => r.f.approvals), "decision")} waiting in the schools`, "/management/staff/staff-payroll");
  const pl = where((r) => r.f.principal_leave > 0);
  push("leave", "Leave", "Action needed", pl, `${plural(sum(pl, (r) => r.f.principal_leave), "leave request")} from the Principal waiting for the Chairman`, "/management/staff/staff-payroll?tab=principals-leave");
  const tr = where((r) => !!r.f.transport && r.f.transport.expired + r.f.transport.expiring > 0);
  const expired = sum(tr, (r) => r.f.transport!.expired), soon = sum(tr, (r) => r.f.transport!.expiring);
  push("transport", "Transport", expired ? "Action needed" : "Watch", tr, [expired ? `${plural(expired, "vehicle or licence document")} expired` : "", soon ? `${soon} expiring within 30 days` : ""].filter(Boolean).join(" · "), "/management/operations/operations?tab=transport");
  const ho = where((r) => (r.f.hostel?.open ?? 0) > 0);
  push("hostel", "Hostel", "Watch", ho, `${plural(sum(ho, (r) => r.f.hostel!.open), "complaint")} open, ${sum(ho, (r) => r.f.hostel!.overdue)} overdue`, "/management/operations/operations?tab=hostel");
  const st = where((r) => (r.f.store?.low ?? 0) > 0);
  push("store", "Store", "Watch", st, `${plural(sum(st, (r) => r.f.store!.low), "item")} low in stock: ${[...new Set(st.flatMap((r) => r.f.store!.low_names))].slice(0, 3).join(", ")}`, "/management/operations/operations?tab=school-store");
  const bad = certs.filter((c) => c.status !== "Valid");
  const urgent = bad.filter((c) => c.status === "Expired" || c.status === "Expiring").length;
  push("compliance", "Compliance", urgent ? "Action needed" : "Watch", where((r) => bad.some((c) => c.institution_id === r.m.id)), `${plural(bad.length, "certificate")} expired or due for renewal`, "/management/education-group/colleges?tab=affiliation-and-compliance");
  return out;
}
/** Only the alerts whose page this login may open. */
const shown = (group: Group, list: Alert[]) => list.filter((a) => group.pages.includes(pageOf(a.href) as Page));

export async function alerts(group: Group) {
  const [list, certs] = await Promise.all([gather(group.members), certificates(group, group.members)]);
  return shown(group, alertsFrom(list, certs, group.members.length));
}

export async function me(group: Group, profile: string, name: string) {
  const [items, read] = await Promise.all([alerts(group), supabaseAdmin.from("staff_notification_reads").select("key").eq("profile_id", profile).like("key", "mgmt:%")]);
  const seen = new Set((check(read) as { key: string }[]).map((x) => x.key));
  return {
    name, title: group.title, group: group.name, role: group.role, pages: group.pages, writes: group.writes, whole: group.scope === "group",
    branches: group.members.map((m) => ({ id: m.id, label: m.label, name: m.name, branch: m.branch, institution: m.institution, code: m.code, kind: m.kind })),
    excluded: group.excluded,
    modules: [...new Set(group.members.flatMap((m) => m.modules))],
    badges: { action: items.filter((a) => a.status === "Action needed").length, unread: items.filter((a) => !seen.has(`mgmt:${a.key}`)).length },
  };
}
export async function notifications(group: Group, profile: string) {
  const [items, read] = await Promise.all([alerts(group), supabaseAdmin.from("staff_notification_reads").select("key").eq("profile_id", profile).like("key", "mgmt:%")]);
  const seen = new Set((check(read) as { key: string }[]).map((x) => x.key));
  return { items: items.map((a) => ({ ...a, read: seen.has(`mgmt:${a.key}`) })) };
}
export async function markRead(profile: string, input: unknown) {
  const { keys } = z.object({ keys: z.array(z.string().regex(/^[a-z]{1,20}$/)).min(1).max(20) }).strict().parse(input);
  check(await supabaseAdmin.from("staff_notification_reads").upsert(keys.map((k) => ({ profile_id: profile, key: `mgmt:${k}` })), { onConflict: "profile_id,key", ignoreDuplicates: true }).select("key"));
  return { ok: true };
}

// ═════════════ dashboard ═════════════
function byMonth<T extends { month: string }>(lists: T[][]) {
  const m = new Map<string, T[]>();
  for (const l of lists) for (const x of l) m.set(x.month, [...(m.get(x.month) ?? []), x]);
  return [...m].sort(([a], [b]) => (a < b ? -1 : 1));
}
const monthName = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString("en-IN", { month: "short", timeZone: "UTC" });
const yearsOf = (list: Row[]) => [...new Set(list.map((r) => r.f.year).filter(Boolean))].join(", ");

/** Students by branch within one institution, or by institution across several. */
function studentSplit(R: Row[]) {
  const names = [...new Set(R.map((r) => r.m.institution))];
  if (names.length < 2) return R.map((r) => ({ label: r.m.label, count: r.f.students }));
  return names.map((n) => ({ label: initials(n), count: sum(R.filter((r) => r.m.institution === n), (r) => r.f.students) }));
}
export async function overview(group: Group, school?: unknown) {
  const list = pick(group, school);
  const [R, certs] = await Promise.all([gather(list), certificates(group, list)]);
  const students = sum(R, (r) => r.f.students);
  const marked = add(R, "attendance", (v) => v.marked); const present = add(R, "attendance", (v) => v.present);
  const collected = add(R, "fees", (v) => v.collected); const owe = add(R, "fees", (v) => v.owe_now);
  const income = add(R, "books", (v) => v.income);
  return {
    year: yearsOf(R), as_of: new Date().toISOString(),
    tiles: {
      students: { total: students, split: studentSplit(R) },
      present: marked === null ? null : { present: present!, marked, pct: pct(present!, marked), absent: marked - present! },
      fees: collected === null ? null : { collected, pct: pct(collected, collected + owe!) },
      outstanding: collected === null ? null : { amount: add(R, "fees", (v) => v.pending)!, overdue: add(R, "fees", (v) => v.overdue)!, students: add(R, "fees", (v) => v.overdue_students)! },
      staff: { total: sum(R, (r) => r.f.staff.total), present: sum(R, (r) => r.f.staff.present) },
      surplus: income === null ? null : { surplus: add(R, "books", (v) => v.surplus)!, income, spending: add(R, "books", (v) => v.spending)! },
    },
    fee_months: byMonth(R.map((r) => r.f.fees?.months ?? [])).map(([m, x]) => ({ label: monthName(m), total: sum(x, (v) => v.total) })),
    attendance_months: byMonth(R.map((r) => r.f.attendance?.months ?? [])).map(([m, x]) => ({ label: monthName(m), pct: pct(sum(x, (v) => v.present), sum(x, (v) => v.total)) ?? 0 })),
    attention: shown(group, alertsFrom(R, certs, group.members.length)),
  };
}

export async function comparison(group: Group) {
  const R = await gather(group.members);
  const fmt = (n: number | null, f: (n: number) => string = (x) => x.toLocaleString("en-IN")) => (n === null ? "—" : f(n));
  const line = (measure: string, one: (r: Row) => string, whole: string) => ({ measure, values: R.map(one), whole });
  const all = (f: (r: Row) => number) => sum(R, f);
  const ratio = (s: number, t: number) => (t ? `${(s / t).toFixed(1)} : 1` : "—");
  const share = (a: number | null, b: number | null) => (a === null || b === null ? "—" : fmt(pct(a, b), (x) => `${x}%`));
  const presentText = (p: number | null, m: number | null) => (p === null || !m ? "—" : `${p.toLocaleString("en-IN")} · ${pct(p, m)}%`);
  const sat = R.filter((r) => r.f.exam);
  const average = sat.length ? Math.round((sum(sat, (r) => r.f.exam!.average * r.f.exam!.sat) / sum(sat, (r) => r.f.exam!.sat)) * 10) / 10 : null;
  const examName = [...new Set(sat.map((r) => r.f.exam!.name))];
  const exam = examName.length === 1 ? examName[0] : "latest exam";
  return {
    as_on: today(),
    branches: R.map((r) => r.m.label),
    rows: [
      line("Students", (r) => fmt(r.f.students), fmt(all((r) => r.f.students))),
      line("Capacity used", (r) => share(r.f.students, r.f.capacity || null), share(all((r) => r.f.students), all((r) => r.f.capacity) || null)),
      line("Present today", (r) => presentText(r.f.attendance?.present ?? null, r.f.attendance?.marked ?? null), presentText(add(R, "attendance", (v) => v.present), add(R, "attendance", (v) => v.marked))),
      line("Staff", (r) => fmt(r.f.staff.total), fmt(all((r) => r.f.staff.total))),
      line("Student–teacher ratio", (r) => ratio(r.f.students, r.f.staff.teachers), ratio(all((r) => r.f.students), all((r) => r.f.staff.teachers))),
      line("Fees collected", (r) => fmt(r.f.fees?.collected ?? null, lakh), fmt(add(R, "fees", (v) => v.collected), lakh)),
      line("Outstanding", (r) => fmt(r.f.fees?.pending ?? null, lakh), fmt(add(R, "fees", (v) => v.pending), lakh)),
      line("Students overdue", (r) => fmt(r.f.fees?.overdue_students ?? null), fmt(add(R, "fees", (v) => v.overdue_students))),
      line(`Average (${exam})`, (r) => fmt(r.f.exam?.average ?? null, (x) => `${x}%`), fmt(average, (x) => `${x}%`)),
      line(`Pass rate (${exam})`, (r) => fmt(passRate(r.f), (x) => `${x}%`), share(add(R, "exam", (v) => v.passed), add(R, "exam", (v) => v.sat))),
      line("Bus riders", (r) => (r.f.transport ? `${r.f.transport.riders} on ${plural(r.f.transport.routes, "route")}` : "—"), add(R, "transport", (v) => v.riders) === null ? "—" : `${add(R, "transport", (v) => v.riders)} on ${plural(add(R, "transport", (v) => v.routes)!, "route")}`),
      line("Hostel", (r) => (r.f.hostel ? plural(r.f.hostel.residents, "resident") : "—"), add(R, "hostel", (v) => v.residents) === null ? "—" : plural(add(R, "hostel", (v) => v.residents)!, "resident")),
      line("Applications", (r) => fmt(r.f.admissions?.applications ?? null), fmt(add(R, "admissions", (v) => v.applications))),
      line(`Payroll (${R.map((r) => r.f.payroll?.month).filter(Boolean).sort().pop() ? monthName(R.map((r) => r.f.payroll?.month).filter((m): m is string => !!m).sort().pop()!) : "latest"})`, (r) => fmt(r.f.payroll?.gross ?? null, lakh), fmt(add(R, "payroll", (v) => v.gross), lakh)),
    ],
  };
}

// ═════════════ calendar ═════════════
export async function calendar(group: Group, from: string, to: string) {
  const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a date.");
  day.parse(from); day.parse(to);
  if (to < from || Date.parse(to) - Date.parse(from) > 400 * 86_400_000) throw new HttpError(400, "Choose a shorter range.");
  const ids = group.members.map((m) => m.id);
  const found = await rows<{ id: string; institution_id: string; title: string; event_date: string; end_date: string | null; kind: string; audience: string; note: string | null }>((a, b) => supabaseAdmin.from("calendar_events").select("id, institution_id, title, event_date, end_date, kind, audience, note").in("institution_id", ids).eq("published", true).lte("event_date", to).order("event_date").order("id").range(a, b));
  const merged = new Map<string, { e: (typeof found)[number]; in: Set<string> }>();
  for (const e of found) {
    if ((e.end_date ?? e.event_date) < from) continue;
    const k = `${e.title}|${e.event_date}|${e.end_date}|${e.kind}|${e.audience}`;
    const x = merged.get(k) ?? { e, in: new Set<string>() };
    x.in.add(e.institution_id); merged.set(k, x);
  }
  return {
    items: [...merged.values()].map(({ e, in: at }) => ({ id: e.id, title: e.title, event_date: e.event_date, end_date: e.end_date, kind: e.kind, note: e.note, audience: at.size === ids.length ? e.audience : `${e.audience} · ${group.members.filter((m) => at.has(m.id)).map((m) => m.label).join(", ")}` })),
  };
}

// ═════════════ the group: institutions, drill-down and comparison ═════════════
async function principals(ids: string[]) {
  const p = await rows<{ institution_id: string; first_name: string; last_name: string; roles: { name: string } | { name: string }[] | null }>((a, b) => supabaseAdmin.from("user_profiles").select("institution_id, first_name, last_name, roles:role_id!inner(name)").in("institution_id", ids).eq("status", "active").eq("roles.name", "Principal").order("id").range(a, b));
  return new Map(p.map((x) => [x.institution_id, `${x.first_name} ${x.last_name}`.trim()]));
}

export function institutionsOf(R: Row[]) {
  const names = [...new Set(R.map((r) => r.m.institution))];
  return names.map((name) => {
    const l = R.filter((r) => r.m.institution === name);
    const students = sum(l, (r) => r.f.students), capacity = sum(l, (r) => r.f.capacity);
    const marked = add(l, "attendance", (v) => v.marked);
    const collected = add(l, "fees", (v) => v.collected), owe = add(l, "fees", (v) => v.owe_now);
    const sat = add(l, "exam", (v) => v.sat);
    const answers = add(l, "satisfaction", (v) => v.answers);
    const income = add(l, "books", (v) => v.income), surplus = add(l, "books", (v) => v.surplus);
    const attendance = marked ? pct(add(l, "attendance", (v) => v.present)!, marked) : null;
    const fees = collected === null ? null : pct(collected, collected + owe!);
    const since = l.map((r) => r.m.since).filter((y): y is number => !!y);
    return {
      name, code: initials(name), kind: l[0].m.kind, board: [...new Set(l.map((r) => r.m.board).filter(Boolean))].join(", "),
      branches: l.map((r) => ({ id: r.m.id, label: r.m.branch || r.m.name, city: r.m.city })),
      since: since.length ? Math.min(...since) : null,
      students, capacity, staff: sum(l, (r) => r.f.staff.total), attendance, fees,
      result: sat ? { label: `${[...new Set(l.map((r) => r.f.exam?.name).filter(Boolean))].length === 1 ? l.find((r) => r.f.exam)!.f.exam!.name : "Latest exam"} pass`, pct: pct(add(l, "exam", (v) => v.passed)!, sat) } : null,
      admissions: add(l, "admissions", (v) => v.admitted) === null ? null : { admitted: add(l, "admissions", (v) => v.admitted)!, seats: add(l, "admissions", (v) => v.seats)! },
      satisfaction: answers ? Math.round((sum(l, (r) => (r.f.satisfaction?.average ?? 0) * (r.f.satisfaction?.answers ?? 0)) / answers) * 10) / 10 : null,
      surplus, surplus_pct: surplus === null || !income ? null : pct(surplus, income),
      needs_look: (attendance !== null && attendance < 90) || (fees !== null && fees < 90),
    };
  });
}
type Institution = ReturnType<typeof institutionsOf>[number];

export async function groupView(group: Group) {
  const ids = group.members.map((m) => m.id);
  const [R, certs, heads, entities, campuses] = await Promise.all([
    gather(group.members), certificates(group, group.members), principals(ids),
    supabaseAdmin.from("edu_legal_entities").select("id, name").eq("group_id", group.id),
    supabaseAdmin.from("campuses").select("institution_id, name, city, latitude, longitude, is_main").in("institution_id", ids).order("is_main", { ascending: false }),
  ]);
  const E = new Map((check(entities) as { id: string; name: string }[]).map((e) => [e.id, e.name]));
  const C = check(campuses) as { institution_id: string; name: string; city: string | null; latitude: number | null; longitude: number | null }[];
  const list = institutionsOf(R).map((i, n) => {
    const mine = group.members.filter((m) => m.institution === i.name);
    const sites = mine.flatMap((m) => { const own = C.filter((c) => c.institution_id === m.id); return own.length ? own.map((c) => ({ school_id: m.id, name: own.length > 1 ? c.name : m.branch || c.city || c.name, lat: c.latitude === null ? null : Number(c.latitude), lng: c.longitude === null ? null : Number(c.longitude) })) : [{ school_id: m.id, name: m.branch || m.city || m.name, lat: null, lng: null }]; });
    return { ...i, number: n + 1, entity: [...new Set(mine.map((m) => (m.entity_id ? E.get(m.entity_id) : "")).filter(Boolean))].join(", "), head: mine.map((m) => heads.get(m.id)).filter(Boolean).join(", "), sites };
  });
  const alertsAcross: { tag: string; tone: "bad" | "warn" | "info"; text: string }[] = [];
  for (const i of list) {
    if (i.attendance !== null && i.attendance < 90) alertsAcross.push({ tag: i.name, tone: "bad", text: `Attendance today is ${i.attendance}%, below 90%.` });
    if (i.fees !== null && i.fees < 90) alertsAcross.push({ tag: i.name, tone: "warn", text: `Fee collection is ${i.fees}% of dues to date.` });
    const due = certs.filter((c) => c.status !== "Valid" && i.branches.some((b) => b.id === c.institution_id));
    if (due.length) alertsAcross.push({ tag: i.name, tone: "warn", text: `${due[0].what} ${due[0].status === "Expired" ? "has expired" : "is due for renewal"}${due.length > 1 ? `, and ${due.length - 1} more` : ""}.` });
    if (i.admissions && i.admissions.seats) alertsAcross.push({ tag: i.name, tone: "info", text: `Admissions ${i.admissions.admitted} of ${i.admissions.seats} seats.` });
  }
  const income = add(R, "books", (v) => v.income), surplus = add(R, "books", (v) => v.surplus);
  const students = sum(R, (r) => r.f.students), capacity = sum(R, (r) => r.f.capacity), teachers = sum(R, (r) => r.f.staff.teachers);
  const collected = add(R, "fees", (v) => v.collected), owe = add(R, "fees", (v) => v.owe_now);
  return {
    name: group.name,
    counts: { schools: list.filter((i) => i.kind === "School").length, colleges: list.filter((i) => i.kind === "College").length, campuses: sum(list, (i) => i.sites.length), entities: E.size },
    tiles: { students, capacity_pct: capacity ? pct(students, capacity) : null, staff: sum(R, (r) => r.f.staff.total), ratio: teachers ? Math.round(students / teachers) : null, fees_pct: collected === null ? null : pct(collected, collected + owe!), surplus, surplus_pct: surplus === null || !income ? null : pct(surplus, income) },
    institutions: list,
    alerts: alertsAcross.slice(0, 12),
  };
}
export const compare = async (group: Group) => ({ institutions: institutionsOf(await gather(group.members)) satisfies Institution[] });

/** Drill-down, third level: one member school's classes. */
export async function drill(group: Group, school: unknown) {
  const m = member(group, school);
  const f = await facts(m);
  return { school: { id: m.id, label: m.branch || m.name, institution: m.institution }, students: f.students, classes: f.classes };
}

// ═════════════ colleges ═════════════
export async function colleges(group: Group) {
  const list = group.members.filter((m) => m.kind === "College");
  const [R, certs] = await Promise.all([gather(list), certificates(group, group.members)]);
  return { colleges: new Set(list.map((m) => m.institution)).size, students: sum(R, (r) => r.f.students), certificates: certs };
}

// ═════════════ branches ═════════════
export async function branches(group: Group) {
  const ids = group.members.map((m) => m.id);
  const [R, heads] = await Promise.all([gather(group.members), principals(ids)]);
  return {
    items: R.map(({ m, f }) => ({ id: m.id, code: m.code, name: m.name, branch: m.branch, institution: m.institution, kind: m.kind, board: m.board, city: m.city, since: m.since, status: m.status, principal: heads.get(m.id) ?? "", students: f.students, capacity: f.capacity, staff: f.staff.total })),
    excluded: group.excluded,
  };
}

// ═════════════ performance and operations ═════════════
const perSchool = async <T>(group: Group, f: (r: Row) => T) => ({ items: (await gather(group.members)).map((r) => ({ id: r.m.id, label: r.m.label, ...f(r) })) });
export const admissions = (group: Group) => perSchool(group, ({ f }) => ({ data: f.admissions }));
export const staffPayroll = (group: Group) => perSchool(group, ({ f }) => ({
  staff: f.staff.total, teachers: f.staff.teachers, students: f.students, present: f.staff.present, on_leave: f.staff.on_leave, leave_waiting: f.staff.leave_waiting, vacancies: f.staff.vacancies, approvals: f.approvals, payroll: f.payroll,
}));
export const operations = (group: Group) => perSchool(group, ({ f }) => ({
  transport: f.transport, hostel: f.hostel, library: f.library, gate: f.gate,
  store: f.store ? { items: f.store.items, low: f.store.low, value: f.store.value } : null,
}));
export async function performanceFinance(group: Group) {
  const R = await gather(group.members);
  return {
    items: R.map(({ m, f }) => ({ id: m.id, label: m.label, collected: f.fees?.collected ?? null, pending: f.fees?.pending ?? null, overdue: f.fees?.overdue ?? null, overdue_students: f.fees?.overdue_students ?? null, rate: rate(f.fees), income: f.books?.income ?? null, spending: f.books?.spending ?? null, surplus: f.books?.surplus ?? null })),
    months: byMonth(R.map((r) => r.f.fees?.months ?? [])).map(([month, x]) => ({ label: monthName(month), total: sum(x, (v) => v.total) })),
  };
}

// ═════════════ group finance ═════════════
export async function groupFinance(group: Group) {
  const [R, ent] = await Promise.all([gather(group.members), supabaseAdmin.from("edu_legal_entities").select("id, name, kind").eq("group_id", group.id).order("name")]);
  const entities = check(ent) as { id: string; name: string; kind: string }[];
  const institutions = institutionsOf(R).map((i) => {
    const l = R.filter((r) => r.m.institution === i.name);
    return { name: i.name, code: i.code, entity: [...new Set(l.map((r) => entities.find((e) => e.id === r.m.entity_id)?.name).filter(Boolean))].join(", "), income: add(l, "books", (v) => v.income), spending: add(l, "books", (v) => v.spending), surplus: i.surplus, fees_pct: i.fees };
  });
  const columns = [...entities.map((e) => ({ id: e.id as string | null, name: e.name })), { id: null, name: "No legal entity" }]
    .map((c) => ({ ...c, rows: R.filter((r) => r.m.entity_id === c.id) })).filter((c) => c.rows.length);
  const income = add(R, "books", (v) => v.income), spending = add(R, "books", (v) => v.spending);
  return {
    tiles: { income, spending, surplus: add(R, "books", (v) => v.surplus), outstanding: add(R, "fees", (v) => v.pending), institutions: institutions.length },
    entities: columns.map((c) => ({ name: c.name, runs: [...new Set(c.rows.map((r) => r.m.label))].join(", "), income: add(c.rows, "books", (v) => v.income), spending: add(c.rows, "books", (v) => v.spending), surplus: add(c.rows, "books", (v) => v.surplus) })),
    institutions,
  };
}

