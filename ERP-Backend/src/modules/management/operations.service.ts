import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { routes as schoolRoutes } from "../school/transport.service";
import { compliance as hrCompliance, fileCompliance } from "../school/hr4.service";
import { yearStart } from "../school/fees.service";
import { member, pick, type Group, type Member } from "./access";
import { audit, tell, type Actor } from "./govern.service";
import { TEACHERS, facts, gather, one, pct, rows, sum, today } from "./facts";

/**
 * The Staff & Payroll and Operations pages. Totals only for staff and children: no person's pay, health or identity
 * records are read. The two changes (a statutory filing and the Principal's own leave) reach member schools only.
 */
const uid = z.string().uuid("Invalid id.");
const withModule = (list: Member[], ...codes: string[]) => list.filter((m) => codes.some((c) => m.modules.includes(c)));
const addDays = (n: number) => new Date(Date.now() + n * 86_400_000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const monthLabel = (m: string, year = false) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString("en-IN", { month: year ? "long" : "short", ...(year ? { year: "numeric" } : {}), timeZone: "UTC" });
const tally = (list: string[]) => { const m = new Map<string, number>(); for (const k of list) m.set(k, (m.get(k) ?? 0) + 1); return [...m].sort((a, b) => b[1] - a[1]).map(([label, count]) => ({ label, count })); };

// ═════════════ staff and payroll ═════════════
export async function staff(group: Group) {
  const R = await gather(group.members);
  const posts = await Promise.all(withModule(group.members, "hr_payroll").map(async (m) => check(await supabaseAdmin.from("hr_vacancies").select("post, posts, stage").eq("institution_id", m.id).not("stage", "in", "(Filled,Rejected)")) as { post: string; posts: number; stage: string }[]));
  const open = posts.flat().filter((p) => p.stage !== "Filled" && p.stage !== "Rejected");
  return {
    total: sum(R, (r) => r.f.staff.total), present: sum(R, (r) => r.f.staff.present), on_leave: sum(R, (r) => r.f.staff.on_leave), leave_waiting: sum(R, (r) => r.f.staff.leave_waiting),
    open_posts: open.length, open_names: [...new Set(open.map((p) => p.post))].slice(0, 4),
    rows: R.map(({ m, f }) => ({ school: m.label, staff: f.staff.total, teaching: sum(f.staff.by_role.filter((x) => TEACHERS.includes(x.role)), (x) => x.count), non_teaching: f.staff.total - f.staff.teachers, ratio: f.staff.teachers ? Math.round((f.students / f.staff.teachers) * 10) / 10 : null })),
  };
}
const ORDER = ["Draft", "Calculated", "Verified", "Approved", "Paid"];
export async function payroll(group: Group, school?: unknown) {
  const list = withModule(pick(group, school), "payroll", "hr_payroll");
  const R = await gather(list);
  const runs = (await Promise.all(list.map(async (m) => check(await supabaseAdmin.from("pay_runs").select("month, status, staff, gross, net").eq("institution_id", m.id).order("month", { ascending: false }).limit(12)) as { month: string; status: string; staff: number; gross: number; net: number }[]))).flat();
  const paid = (await Promise.all(list.map(async (m) => rows<{ month: string; paid_on: string }>((a, b) => supabaseAdmin.from("pay_payments").select("month, paid_on").eq("institution_id", m.id).eq("status", "Paid").gte("month", addDays(-400).slice(0, 7)).order("id").range(a, b))))).flat();
  const months = [...new Set(runs.map((r) => r.month))].sort().reverse().slice(0, 12).map((month) => {
    const l = runs.filter((r) => r.month === month);
    return { month, label: monthLabel(month, true), staff: sum(l, (r) => r.staff), gross: sum(l, (r) => Number(r.gross)), net: sum(l, (r) => Number(r.net)), status: ORDER[Math.min(...l.map((r) => ORDER.indexOf(r.status)))] ?? l[0].status, paid_on: paid.filter((p) => p.month === month).map((p) => p.paid_on).sort().pop() ?? "" };
  });
  const books = R.map((r) => r.f.books).filter((b) => b !== null);
  const salaries = books.length ? sum(books, (b) => sum(b!.expense_lines.filter((l) => /salar|wage/i.test(l.name)), (l) => l.amount)) : null;
  return { has_payroll: list.length > 0, year: R[0]?.f.year ?? "", as_of: new Date().toISOString(), latest: months[0] ?? null, salaries, salaries_pct: salaries === null ? null : pct(salaries, sum(books, (b) => b!.spending)), months };
}
export async function analytics(group: Group) {
  const list = withModule(group.members, "hr_payroll");
  const R = await gather(list);
  const now = today(); const ys = R.map((r) => r.f.year_start).sort()[0] ?? `${now.slice(0, 4)}-04-01`;
  const yearAgo = addDays(-365);
  const each = await Promise.all(list.map(async (m) => {
    const [people, exits, leave, runs] = await Promise.all([
      rows<{ profile_id: string; department: string | null; joined_on: string | null }>((a, b) => supabaseAdmin.from("hr_staff").select("profile_id, department, joined_on").eq("institution_id", m.id).order("profile_id").range(a, b)),
      rows<{ staff_id: string; last_day: string; reason: string; status: string }>((a, b) => supabaseAdmin.from("hr_exits").select("staff_id, last_day, reason, status").eq("institution_id", m.id).in("status", ["Approved", "Relieved"]).order("id").range(a, b)),
      rows<{ from_date: string; days: number }>((a, b) => supabaseAdmin.from("leave_requests").select("from_date, days").eq("institution_id", m.id).eq("status", "Approved").gte("from_date", ys).order("id").range(a, b)),
      check(await supabaseAdmin.from("pay_runs").select("month, gross").eq("institution_id", m.id).gte("month", ys.slice(0, 7)).order("month")) as { month: string; gross: number }[],
    ]);
    return { people, exits, leave, runs };
  }));
  const months: string[] = [];
  for (let d = new Date(`${ys.slice(0, 7)}-01T00:00:00Z`); d.toISOString().slice(0, 7) <= now.slice(0, 7) && months.length < 12; d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))) months.push(d.toISOString().slice(0, 7));
  const people = each.flatMap((e) => e.people), exits = each.flatMap((e) => e.exits), leave = each.flatMap((e) => e.leave), runs = each.flatMap((e) => e.runs);
  const recent = exits.filter((e) => e.last_day >= yearAgo && e.last_day <= now);
  const head = sum(R, (r) => r.f.staff.total), teachers = sum(R, (r) => r.f.staff.teachers);
  const dept = new Map(people.map((p) => [p.profile_id, p.department || "Other"]));
  const cost = months.map((m) => ({ label: monthLabel(m), value: sum(runs.filter((r) => r.month === m), (r) => Number(r.gross)) })).filter((x) => x.value > 0);
  const taken = months.map((m) => ({ label: monthLabel(m), value: head ? Math.round((sum(leave.filter((l) => l.from_date.startsWith(m)), (l) => Number(l.days)) / head) * 10) / 10 : 0 }));
  // staff on the rolls at the end of each month, from joining and leaving dates
  const headcount = months.map((m) => ({ label: monthLabel(m), value: people.filter((p) => (p.joined_on ?? "0000") <= `${m}-31` && !exits.some((e) => e.staff_id === p.profile_id && e.status === "Relieved" && e.last_day.slice(0, 7) < m)).length }));
  return {
    has_hr: list.length > 0, year: R[0]?.f.year ?? "", headcount: head, teaching: teachers, non_teaching: head - teachers,
    exits: recent.length, attrition: head ? Math.round((recent.length / head) * 1000) / 10 : null,
    payroll: cost[cost.length - 1] ?? null, leave_per_person: taken.length ? Math.round((sum(taken, (t) => t.value) / taken.length) * 10) / 10 : null,
    headcount_by_month: headcount, payroll_by_month: cost, leave_by_month: taken,
    exits_by_dept: tally(recent.map((e) => dept.get(e.staff_id) ?? "Other")), exit_reasons: tally(recent.map((e) => e.reason || "Not given")),
  };
}

// ═════════════ statutory compliance: the HR portal's calendar ═════════════
export async function compliance(group: Group) {
  const list = withModule(group.members, "hr_payroll");
  const each = await Promise.all(list.map(async (m) => (await hrCompliance(m.id)).items.map((x) => ({ ...x, school: m.label, writable: m.writable }))));
  const items = each.flat().sort((a, b) => (a.due_on < b.due_on ? -1 : 1));
  const now = today();
  const soon = items.filter((x) => x.status === "Due" && x.due_on >= now && x.due_on <= addDays(14));
  const filed = items.filter((x) => x.status === "Filed");
  const next = items.find((x) => x.status === "Due" && /24Q|return/i.test(x.what));
  return { items, soon: soon.length, soon_note: [...new Set(soon.map((x) => x.what.split(" ")[0]))].slice(0, 3).join(" and "), overdue: items.filter((x) => x.status === "Overdue").length, filed: filed.length, next: next ? { what: next.what, due_on: next.due_on } : null };
}
export async function markFiled(group: Group, id: string, input: unknown, actor: Actor) {
  const item = check(await supabaseAdmin.from("hr_compliance").select("id, institution_id, what, period").eq("id", uid.parse(id)).in("institution_id", withModule(group.members, "hr_payroll").map((m) => m.id)).maybeSingle()) as { id: string; institution_id: string; what: string; period: string } | null;
  if (!item) throw new HttpError(404, "Filing not found.");
  const school = member(group, item.institution_id);
  if (!school.writable) throw new HttpError(403, "This school's subscription has expired, so nothing can be changed.");
  await fileCompliance(school.id, item.id, input);
  await audit(actor, school, group, "MANAGEMENT statutory filing marked", { what: item.what, period: item.period });
  await tell(actor, school, group, `HR: ${item.what} (${item.period}) marked as filed by the management`);
  return { ok: true };
}

// ═════════════ the Principal's own leave ═════════════
interface Leave { id: string; institution_id: string; profile_id: string; leave_type: string; from_date: string; to_date: string; days: number; reason: string; status: string; created_at: string; who: { first_name: string; last_name: string; roles: { name: string } | { name: string }[] | null } | { first_name: string; last_name: string; roles: { name: string } | { name: string }[] | null }[] | null }
const LEAVE = "id, institution_id, profile_id, leave_type, from_date, to_date, days, reason, status, created_at, who:profile_id(first_name, last_name, roles:role_id(name))";
const isPrincipals = (l: Leave) => one(one(l.who)?.roles ?? null)?.name === "Principal";
export async function principalLeave(group: Group) {
  const ids = group.members.map((m) => m.id);
  const heads = check(await supabaseAdmin.from("user_profiles").select("id, roles:role_id!inner(name)").in("institution_id", ids).eq("roles.name", "Principal")) as { id: string }[];
  if (!heads.length) return { items: [] };
  const found = check(await supabaseAdmin.from("leave_requests").select(LEAVE).in("institution_id", ids).in("profile_id", heads.map((h) => h.id)).in("status", ["Pending", "Approved", "Rejected"]).order("created_at", { ascending: false }).limit(100)) as unknown as Leave[];
  return {
    items: found.filter(isPrincipals).map((l) => { const w = one(l.who); return { id: l.id, school: group.members.find((m) => m.id === l.institution_id)?.label ?? "", name: w ? `${w.first_name} ${w.last_name}`.trim() : "", type: l.leave_type, from: l.from_date, to: l.to_date, days: Number(l.days), reason: l.reason, status: l.status }; }),
  };
}
export async function decidePrincipalLeave(group: Group, id: string, input: unknown, actor: Actor) {
  const { action } = z.object({ action: z.enum(["approve", "reject"]) }).strict().parse(input);
  const l = check(await supabaseAdmin.from("leave_requests").select(LEAVE).eq("id", uid.parse(id)).in("institution_id", group.members.map((m) => m.id)).maybeSingle()) as unknown as Leave | null;
  // only a Principal's leave comes to the management; everyone else's is decided inside the school
  if (!l || !isPrincipals(l)) throw new HttpError(404, "Leave request not found.");
  if (l.status !== "Pending") throw new HttpError(409, "That was already decided.");
  const school = member(group, l.institution_id);
  if (!school.writable) throw new HttpError(403, "This school's subscription has expired, so nothing can be changed.");
  const status = action === "approve" ? "Approved" : "Rejected";
  const done = check(await supabaseAdmin.from("leave_requests").update({ status, decided_by: actor.profile, decided_at: new Date().toISOString() }).eq("id", l.id).eq("institution_id", school.id).eq("status", "Pending").select("id")) as unknown[];
  if (!done.length) throw new HttpError(409, "That was already decided.");
  await audit(actor, school, group, `MANAGEMENT principal leave ${status.toLowerCase()}`, { from: l.from_date, to: l.to_date, days: l.days });
  await tell(actor, school, group, `HR: the Principal's ${l.leave_type.toLowerCase()} leave from ${l.from_date} was ${status.toLowerCase()} by the management`);
  return { ok: true };
}

// ═════════════ operations ═════════════
const income = (r: Awaited<ReturnType<typeof gather>>, match: RegExp) => { const books = r.map((x) => x.f.books).filter((b) => b !== null); return books.length ? sum(books, (b) => sum(b!.income_lines.filter((l) => match.test(l.name)), (l) => l.amount)) : null; };
export async function transport(group: Group) {
  const list = withModule(group.members, "transport");
  const R = await gather(list);
  const month = `${today().slice(0, 7)}-01`;
  const each = await Promise.all(list.map(async (m) => {
    const [r, v, late] = await Promise.all([
      schoolRoutes(m.id),
      supabaseAdmin.from("tr_vehicles").select("id, reg_no, route, status").eq("institution_id", m.id),
      supabaseAdmin.from("tr_trips").select("route_id, trip_on").eq("institution_id", m.id).eq("status", "Delayed").gte("trip_on", month).order("trip_on", { ascending: false }),
    ]);
    const vehicles = check(v) as { id: string; reg_no: string; route: string; status: string }[];
    const delayed = check(late) as { route_id: string; trip_on: string }[];
    return {
      vehicles: vehicles.length,
      late: delayed.map((d) => ({ on: d.trip_on, route: r.items.find((x) => x.id === d.route_id)?.name ?? "" })),
      routes: r.items.filter((x) => x.status === "Active").map((x) => ({ id: x.id, school: m.label, route: x.name, area: x.area, students: x.students, bus: vehicles.filter((y) => y.route === x.name && y.status === "Active").map((y) => y.reg_no).join(", ") })),
    };
  }));
  const routes = each.flatMap((e) => e.routes), late = each.flatMap((e) => e.late).sort((a, b) => (a.on < b.on ? 1 : -1));
  return { has: list.length > 0, riders: sum(routes, (r) => r.students), vehicles: sum(each, (e) => e.vehicles), income: income(R, /transport/i), late: late.length, last_late: late[0] ?? null, routes };
}
export async function hostel(group: Group) {
  const list = withModule(group.members, "hostel");
  const R = await gather(list);
  const each = await Promise.all(list.map(async (m) => {
    const q = <T>(table: string, columns: string) => rows<T>((a, b) => supabaseAdmin.from(table).select(columns).eq("institution_id", m.id).order("id").range(a, b));
    const [hostels, rooms, beds, allocations] = await Promise.all([
      q<{ id: string; name: string; gender: string | null; status: string }>("hostels", "id, name, gender, status"),
      q<{ id: string; hostel_id: string; maintenance: boolean | null }>("hostel_rooms", "id, hostel_id, maintenance"),
      q<{ id: string; room_id: string }>("hostel_beds", "id, room_id"),
      q<{ bed_id: string; status: string }>("hostel_allocations", "id, bed_id, status"),
    ]);
    const living = allocations.filter((a) => a.status !== "Vacated");
    const taken = new Set(living.map((a) => a.bed_id));
    const shut = new Set(rooms.filter((r) => r.maintenance).map((r) => r.id));
    const occupancy = hostels.filter((h) => h.status === "Active").map((h) => {
      const mine = new Set(rooms.filter((r) => r.hostel_id === h.id).map((r) => r.id));
      const own = beds.filter((b) => mine.has(b.room_id));
      return { name: h.name, gender: h.gender ?? "", used: own.filter((b) => taken.has(b.id)).length, usable: own.filter((b) => !shut.has(b.room_id)).length };
    });
    const blocked = beds.filter((b) => shut.has(b.room_id)).length;
    return { m, residents: living.length, away: living.filter((a) => a.status === "On home leave").length, beds: beds.length, blocked, free: beds.filter((b) => !shut.has(b.room_id) && !taken.has(b.id)).length, occupancy };
  }));
  return {
    has: list.length > 0, schools: list.map((m) => m.label),
    residents: sum(each, (e) => e.residents), away: sum(each, (e) => e.away), beds: sum(each, (e) => e.beds), free: sum(each, (e) => e.free), blocked: sum(each, (e) => e.blocked),
    open: sum(R, (r) => r.f.hostel?.open), overdue: sum(R, (r) => r.f.hostel?.overdue), income: income(R, /hostel|mess/i),
    occupancy: each.flatMap((e) => e.occupancy.map((h) => ({ label: [h.name, h.gender].filter(Boolean).join(" · ") + (each.length > 1 ? ` · ${e.m.short}` : ""), used: h.used, usable: h.usable }))),
  };
}
/** The months of the academic year so far, as yyyy-mm. */
function monthsSince(start: string) {
  const out: string[] = [];
  for (let d = new Date(`${start.slice(0, 7)}-01T00:00:00Z`); d.toISOString().slice(0, 7) <= today().slice(0, 7) && out.length < 12; d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))) out.push(d.toISOString().slice(0, 7));
  return out;
}
/** A row count read without fetching any row. */
async function countOf(q: PromiseLike<{ count: number | null; error: { message: string } | null }>) {
  const r = await q;
  check({ data: null, error: r.error });
  return r.count ?? 0;
}
const counted = (table: string, inst: string) => supabaseAdmin.from(table).select("*", { count: "exact", head: true }).eq("institution_id", inst);

export async function library(group: Group) {
  const list = withModule(group.members, "library");
  const now = today();
  const each = await Promise.all(list.map(async (m) => {
    const since = await yearStart(m.id);
    const [books, members, loans, fines, settings] = await Promise.all([
      rows<{ copies: number }>((a, b) => supabaseAdmin.from("lib_books").select("copies").eq("institution_id", m.id).order("id").range(a, b)),
      countOf(counted("lib_members", m.id)),
      rows<{ due_on: string }>((a, b) => supabaseAdmin.from("lib_issues").select("due_on").eq("institution_id", m.id).eq("status", "Issued").order("id").range(a, b)),
      rows<{ amount: number }>((a, b) => supabaseAdmin.from("lib_fines").select("amount").eq("institution_id", m.id).eq("status", "Paid").gte("settled_on", since).order("id").range(a, b)),
      supabaseAdmin.from("lib_settings").select("late_student").eq("institution_id", m.id).maybeSingle(),
    ]);
    return { copies: sum(books, (x) => x.copies), members, on_loan: loans.length, overdue: loans.filter((l) => l.due_on < now).length, fines: sum(fines, (x) => x.amount), per_day: (check(settings) as { late_student: number } | null)?.late_student ?? null };
  }));
  const rates = [...new Set(each.map((e) => e.per_day).filter((n): n is number => n !== null))].sort((a, b) => a - b);
  return { has: list.length > 0, schools: list.map((m) => m.label), copies: sum(each, (e) => e.copies), members: sum(each, (e) => e.members), on_loan: sum(each, (e) => e.on_loan), overdue: sum(each, (e) => e.overdue), fines: sum(each, (e) => e.fines), rates };
}
export async function store(group: Group) {
  const list = withModule(group.members, "inventory");
  const each = await Promise.all(list.map(async (m) => {
    const since = await yearStart(m.id);
    const [bills, returns, items, receipts, suppliers] = await Promise.all([
      rows<{ amount: number; sold_on: string; store_bill_lines: { item_id: string }[] | null }>((a, b) => supabaseAdmin.from("store_bills").select("amount, sold_on, store_bill_lines(item_id)").eq("institution_id", m.id).order("id").range(a, b)),
      rows<{ refund: number | null; returned_on: string }>((a, b) => supabaseAdmin.from("store_returns").select("refund, returned_on").eq("institution_id", m.id).gte("returned_on", since).order("id").range(a, b)),
      rows<{ id: string; c: { name: string } | { name: string }[] | null }>((a, b) => supabaseAdmin.from("inv_items").select("id, c:category_id(name)").eq("institution_id", m.id).order("id").range(a, b)),
      rows<{ supplier_id: string | null; inv_grn_lines: { item_id: string; qty: number; price: number; rejected: number | null }[] | null }>((a, b) => supabaseAdmin.from("inv_grns").select("supplier_id, inv_grn_lines(item_id, qty, price, rejected)").eq("institution_id", m.id).gte("received_on", since).order("id").range(a, b)),
      supabaseAdmin.from("inv_suppliers").select("id, name").eq("institution_id", m.id),
    ]);
    // the store's goods: uniforms, and whatever has been sold over its counter
    const goods = new Set([...bills.flatMap((x) => (x.store_bill_lines ?? []).map((l) => l.item_id)), ...items.filter((x) => /uniform/i.test(one(x.c)?.name ?? "")).map((x) => x.id)]);
    const names = new Map((check(suppliers) as { id: string; name: string }[]).map((x) => [x.id, x.name]));
    const bought = receipts.map((g) => ({ supplier: names.get(g.supplier_id ?? "") ?? "", value: sum((g.inv_grn_lines ?? []).filter((l) => goods.has(l.item_id)), (l) => (l.qty - (l.rejected ?? 0)) * l.price) })).filter((g) => g.value > 0);
    const sold = bills.filter((x) => x.sold_on >= since);
    return {
      bills: sold.length, sales: sum(sold, (x) => x.amount) - sum(returns, (r) => r.refund), purchases: sum(bought, (g) => g.value), bought,
      months: monthsSince(since).map((month) => ({ month, total: sum(sold.filter((x) => x.sold_on.startsWith(month)), (x) => x.amount) - sum(returns.filter((r) => r.returned_on.startsWith(month)), (r) => r.refund) })),
    };
  }));
  const sales = sum(each, (e) => e.sales), purchases = sum(each, (e) => e.purchases);
  const by = new Map<string, number>();
  for (const g of each.flatMap((e) => e.bought)) if (g.supplier) by.set(g.supplier, (by.get(g.supplier) ?? 0) + g.value);
  const months = new Map<string, number>();
  for (const x of each.flatMap((e) => e.months)) months.set(x.month, (months.get(x.month) ?? 0) + x.total);
  return {
    has: list.length > 0, sales, bills: sum(each, (e) => e.bills), purchases, margin: sales - purchases, margin_pct: sales > 0 ? Math.round(((sales - purchases) / sales) * 1000) / 10 : null,
    suppliers: [...by].sort((a, b) => b[1] - a[1]).map(([name]) => name),
    months: [...months].sort(([a], [b]) => (a < b ? -1 : 1)).map(([month, total]) => ({ label: monthLabel(month), total })),
  };
}
/**
 * Health and gate safety today, as counts only. Health tables are counted without fetching a row, so no child's name,
 * complaint or record leaves the school.
 */
export async function safety(group: Group) {
  const now = today(), month = `${now.slice(0, 7)}-01`;
  const health = withModule(group.members, "health_welfare"), gate = withModule(group.members, "visitors");
  const [sick, due, late, campus, incidents, drills] = await Promise.all([
    Promise.all(health.map((m) => countOf(counted("medical_visits", m.id).eq("status", "In clinic")))),
    Promise.all(health.map((m) => countOf(counted("student_vaccines", m.id).eq("status", "Due")))),
    Promise.all(gate.map(async (m) => ({ all: await countOf(counted("gate_late_arrivals", m.id).eq("late_date", now)), told: await countOf(counted("gate_late_arrivals", m.id).eq("late_date", now).eq("sms", true)) }))),
    Promise.all(gate.map(async (m) => {
      const [students, left, staff, visitors] = await Promise.all([
        countOf(counted("attendance_records", m.id).eq("att_date", now).in("status", ["P", "L", "H"])),
        countOf(counted("gate_passes", m.id).eq("pass_date", now).eq("for_kind", "Student").eq("status", "Left")),
        countOf(counted("staff_attendance", m.id).eq("att_date", now).in("status", ["P", "L", "H"]).is("out_time", null)),
        rows<{ party: number | null }>((a, b) => supabaseAdmin.from("visitors").select("party").eq("institution_id", m.id).eq("status", "Checked in").order("id").range(a, b)),
      ]);
      return Math.max(0, students - left) + staff + sum(visitors, (v) => v.party ?? 1);
    })),
    Promise.all(group.members.map((m) => countOf(counted("campus_incidents", m.id).eq("severity", "High").gte("incident_date", month)))),
    Promise.all(gate.map(async (m) => ({ school: m.label, done: (await countOf(counted("gate_alerts", m.id).eq("drill", true).in("atype", ["Evacuation drill", "Fire"]).gte("raised_at", `${month}T00:00:00+05:30`))) > 0 }))),
  ]);
  const total = (l: number[]) => sum(l, (n) => n);
  return {
    sick: health.length ? total(sick) : null, vaccines_due: health.length ? total(due) : null,
    late: gate.length ? sum(late, (l) => l.all) : null, late_told: sum(late, (l) => l.told),
    on_campus: gate.length ? total(campus) : null,
    serious: total(incidents), drills_missing: drills.filter((d) => !d.done).map((d) => d.school), drills_checked: drills.length,
  };
}
export async function wallet(group: Group) {
  const list = withModule(group.members, "cafeteria");
  const month = `${today().slice(0, 7)}-01`;
  // the days shown go back two weeks, across the turn of a month
  const from = [month, addDays(-14)].sort()[0];
  const dayOf = (at: string) => new Date(at).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  const each = await Promise.all(list.map(async (m) => {
    const [wallets, txns, sales] = await Promise.all([
      rows<{ balance: number }>((a, b) => supabaseAdmin.from("canteen_wallets").select("balance").eq("institution_id", m.id).order("student_id").range(a, b)),
      rows<{ amount: number; txn_on: string }>((a, b) => supabaseAdmin.from("canteen_txns").select("amount, txn_on").eq("institution_id", m.id).eq("kind", "Top-up").gte("txn_on", from).order("id").range(a, b)),
      rows<{ amount: number; sold_at: string }>((a, b) => supabaseAdmin.from("canteen_sales").select("amount, sold_at").eq("institution_id", m.id).gte("sold_at", `${from}T00:00:00+05:30`).order("id").range(a, b)),
    ]);
    return { wallets, txns, sales: sales.map((x) => ({ amount: x.amount, on: dayOf(x.sold_at) })) };
  }));
  const wallets = each.flatMap((e) => e.wallets), txns = each.flatMap((e) => e.txns), sales = each.flatMap((e) => e.sales);
  const ups = txns.filter((t) => t.txn_on >= month);
  const days = [...new Set([...txns.map((t) => t.txn_on), ...sales.map((x) => x.on)])].sort().reverse().slice(0, 14);
  return {
    has: list.length > 0, wallets: wallets.length, balance: sum(wallets, (w) => w.balance), low: wallets.filter((w) => w.balance < LOW_WALLET).length, low_under: LOW_WALLET,
    topped: sum(ups, (t) => t.amount), topups: ups.length, spent: sum(sales.filter((x) => x.on >= month), (x) => x.amount),
    days: days.map((date) => ({ date, topups: sum(txns.filter((t) => t.txn_on === date), (t) => t.amount), purchases: sum(sales.filter((x) => x.on === date), (x) => x.amount) })),
  };
}
const LOW_WALLET = 100;
export async function houses(group: Group) {
  const list = withModule(group.members, "house_points", "activities_events");
  const each = await Promise.all(list.map(async (m) => {
    const since = await yearStart(m.id);
    const [h, points] = await Promise.all([
      supabaseAdmin.from("act_houses").select("id, name").eq("institution_id", m.id).order("name"),
      rows<{ id: string; house_id: string; student_label: string; points: number; reason: string; awarded_by: string; awarded_on: string }>((a, b) => supabaseAdmin.from("act_house_points").select("id, house_id, student_label, points, reason, awarded_by, awarded_on").eq("institution_id", m.id).gte("awarded_on", since).order("id").range(a, b)),
    ]);
    const names = new Map((check(h) as { id: string; name: string }[]).map((x) => [x.id, x.name]));
    return {
      houses: [...names].map(([id, name]) => ({ name, points: sum(points.filter((p) => p.house_id === id), (p) => p.points) })),
      awards: points.map((p) => ({ id: p.id, date: p.awarded_on, student: p.student_label, house: names.get(p.house_id) ?? "", school: list.length > 1 ? m.short : "", points: p.points, reason: p.reason, by: p.awarded_by })),
    };
  }));
  // branches that share a house name compete as one house
  const standing = new Map<string, { name: string; points: number }>();
  for (const x of each.flatMap((e) => e.houses)) { const k = x.name.trim().toLowerCase(); const have = standing.get(k); standing.set(k, { name: have?.name ?? x.name, points: (have?.points ?? 0) + x.points }); }
  const first = list[0] ? await facts(list[0]) : null;
  return {
    has: list.length > 0, year: first?.year ?? "",
    standings: [...standing.values()].sort((a, b) => b.points - a.points || a.name.localeCompare(b.name)),
    recent: each.flatMap((e) => e.awards).sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 20),
  };
}
