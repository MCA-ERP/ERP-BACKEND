import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { TtlCache } from "../../lib/ttl-cache";
import { onInvalidate } from "../../lib/cache-bus";
import { everyone } from "../school/fees2.service";
import { yearStart } from "../school/fees.service";
import { statements } from "../accounts/accounts-gl.service";
import type { Member } from "./access";

/**
 * One member school's figures, counted from the records its own portals write. Totals only: no student is named, and
 * health, counselling and identity records are never read. An area the school's plan lacks is null, not zero.
 */
export const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const daysFrom = (n: number) => new Date(Date.now() + n * 86_400_000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
export const pct = (a: number, b: number): number | null => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);
export const sum = <T>(list: T[], f: (x: T) => number | null | undefined) => list.reduce((n, x) => n + (f(x) ?? 0), 0);
export const one = <T>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? (v[0] ?? null) : (v ?? null));

type Res = PromiseLike<{ data: unknown; error: { message: string; code?: string } | null }>;
export async function rows<T>(build: (from: number, to: number) => Res): Promise<T[]> {
  const out: T[] = [];
  for (let a = 0; ; a += 1000) { const r = check(await build(a, a + 999)) as T[]; out.push(...r); if (r.length < 1000) return out; }
}
type Counted = PromiseLike<{ count: number | null; error: { message: string; code?: string } | null }>;
async function count(q: Counted): Promise<number> {
  const r = await q;
  check({ data: null, error: r.error });
  return r.count ?? 0;
}
const head = (table: string, inst: string) => supabaseAdmin.from(table).select("*", { count: "exact", head: true }).eq("institution_id", inst);
const STAFFLESS = "(Parent,Student,Applicant)";
export const TEACHERS = ["Faculty", "ClassTeacher", "HOD"];
const PRESENT = ["P", "L", "H"];

export interface Line { name: string; amount: number }
export interface ClassRow { id: string; name: string; students: number; capacity: number; sections: number; present_pct: number | null; avg_pct: number | null }
export interface Mark { student_id: string; subject_id: string; marks: number }
/** One exam: each student's average across subjects, the school average, and how many passed every subject they sat. */
export function examResult(marks: Mark[], max: number, pass: number) {
  const subject = new Map<string, number>();
  for (const x of marks) subject.set(`${x.student_id}|${x.subject_id}`, (subject.get(`${x.student_id}|${x.subject_id}`) ?? 0) + Number(x.marks));
  const kid = new Map<string, { sum: number; n: number; failed: boolean }>();
  for (const [k, v] of subject) { const id = k.split("|")[0]; const p = Math.min(100, (v / max) * 100); const x = kid.get(id) ?? { sum: 0, n: 0, failed: false }; x.sum += p; x.n++; if (p < pass) x.failed = true; kid.set(id, x); }
  const kids = new Map([...kid].map(([id, x]) => [id, x.sum / x.n]));
  const total = [...kids.values()].reduce((n, v) => n + v, 0);
  return { kids, average: kids.size ? Math.round((total / kids.size) * 10) / 10 : 0, sat: kids.size, passed: [...kid.values()].filter((x) => !x.failed).length };
}
export const examMarks = (inst: string, exam: string) => rows<Mark>((a, b) => supabaseAdmin.from("exam_marks").select("student_id, subject_id, marks").eq("institution_id", inst).eq("exam_id", exam).eq("absent", false).not("marks", "is", null).order("id").range(a, b));

export interface Facts {
  year: string; year_start: string;
  students: number; capacity: number; classes: ClassRow[];
  attendance: { present: number; marked: number; months: { month: string; present: number; total: number }[] } | null;
  staff: { total: number; teachers: number; present: number; on_leave: number; leave_waiting: number; vacancies: number; by_role: { role: string; label: string; count: number }[] };
  payroll: { month: string; status: string; staff: number; gross: number; net: number } | null;
  fees: { annual: number; collected: number; pending: number; owe_now: number; overdue: number; overdue_students: number; months: { month: string; total: number }[] } | null;
  books: {
    income: number; spending: number; surplus: number; income_lines: Line[]; expense_lines: Line[]; concessions: number;
    assets: Line[]; liabilities: Line[]; funds: Line[];
  } | null;
  exam: { name: string; average: number; sat: number; passed: number } | null;
  syllabus: { done: number; planned: number } | null;
  admissions: { enquiries: number; applications: number; approved: number; admitted: number; rejected: number; seats: number } | null;
  transport: { riders: number; routes: number; vehicles: number; expired: number; expiring: number } | null;
  hostel: { residents: number; beds: number; open: number; overdue: number } | null;
  library: { issued: number; overdue: number } | null;
  store: { items: number; low: number; value: number; low_names: string[] } | null;
  gate: { passes_today: number; waiting: number } | null;
  satisfaction: { average: number; answers: number } | null;
  approvals: number;
  /** The Principal's own leave requests waiting. */
  principal_leave: number;
}

const cache = new TtlCache<Facts>();
onInvalidate("management", () => cache.clear());
// kept per school and per set of modules: a role that may not see fees never shares a copy with one that may
export const facts = (m: Member): Promise<Facts> => cache.get(`${m.id}|${[...m.modules].sort().join(",")}`, () => load(m), () => 60_000);

async function load(m: Member): Promise<Facts> {
  const inst = m.id;
  const has = (...codes: string[]) => codes.some((c) => m.modules.includes(c));
  const now = today();
  const year = check(await supabaseAdmin.from("academic_years").select("id, name, start_date").eq("institution_id", inst).eq("is_current", true).maybeSingle()) as { id: string; name: string; start_date: string } | null;
  const ys = await yearStart(inst);

  const [grades, sections, enrolled] = await Promise.all([
    supabaseAdmin.from("grades").select("id, name").eq("institution_id", inst).eq("is_active", true).order("sort_order"),
    year ? supabaseAdmin.from("sections").select("id, grade_id, capacity").eq("institution_id", inst).eq("academic_year_id", year.id) : Promise.resolve({ data: [], error: null }),
    year ? rows<{ student_id: string; grade_id: string }>((a, b) => supabaseAdmin.from("student_enrollments").select("student_id, grade_id").eq("institution_id", inst).eq("academic_year_id", year.id).not("status", "in", "(Left,Transferred)").order("student_id").range(a, b)) : Promise.resolve([]),
  ]);
  const G = check(grades) as { id: string; name: string }[];
  const S = check(sections) as { id: string; grade_id: string; capacity: number }[];

  let attendance: Facts["attendance"] = null;
  const dayBy = new Map<string, { p: number; t: number }>();
  if (has("attendance")) {
    const [day, months] = await Promise.all([
      rows<{ section_id: string | null; status: string }>((a, b) => supabaseAdmin.from("attendance_records").select("section_id, status").eq("institution_id", inst).eq("att_date", now).order("student_id").range(a, b)),
      supabaseAdmin.rpc("edu_attendance_months", { p_institution: inst, p_from: ys }),
    ]);
    const gradeOf = new Map(S.map((s) => [s.id, s.grade_id]));
    let present = 0, marked = 0;
    for (const r of day) {
      if (r.status === "V") continue;
      marked++; const here = PRESENT.includes(r.status); if (here) present++;
      const g = r.section_id ? gradeOf.get(r.section_id) : undefined;
      if (g) { const x = dayBy.get(g) ?? { p: 0, t: 0 }; x.t++; if (here) x.p++; dayBy.set(g, x); }
    }
    attendance = { present, marked, months: (check(months) as { month: string; present: number; total: number }[]).map((x) => ({ month: x.month, present: Number(x.present), total: Number(x.total) })) };
  }

  // the latest exam that has marks: average, and how many students passed every subject they sat
  let exam: Facts["exam"] = null;
  const avgBy = new Map<string, { sum: number; n: number }>();
  if (has("exams")) {
    const [list, rule] = await Promise.all([
      supabaseAdmin.from("exams").select("id, name, exam_types:exam_type_id(max_marks)").eq("institution_id", inst).order("ends_on", { ascending: false }).limit(8),
      supabaseAdmin.from("academic_rules").select("pass_mark").eq("institution_id", inst).maybeSingle(),
    ]);
    const pass = (check(rule) as { pass_mark: number } | null)?.pass_mark ?? 33;
    const gradeOfKid = new Map(enrolled.map((e) => [e.student_id, e.grade_id]));
    for (const e of check(list) as unknown as { id: string; name: string; exam_types: { max_marks: number } | { max_marks: number }[] | null }[]) {
      const marks = await examMarks(inst, e.id);
      if (!marks.length) continue;
      const r = examResult(marks, one(e.exam_types)?.max_marks ?? 100, pass);
      for (const [id, x] of r.kids) { const g = gradeOfKid.get(id); if (g) { const y = avgBy.get(g) ?? { sum: 0, n: 0 }; y.sum += x; y.n++; avgBy.set(g, y); } }
      exam = { name: e.name, average: r.average, sat: r.sat, passed: r.passed };
      break;
    }
  }

  const classes: ClassRow[] = G.map((g) => {
    const secs = S.filter((s) => s.grade_id === g.id); const d = dayBy.get(g.id); const a = avgBy.get(g.id);
    return { id: g.id, name: g.name, students: enrolled.filter((e) => e.grade_id === g.id).length, capacity: sum(secs, (s) => s.capacity), sections: secs.length, present_pct: d ? pct(d.p, d.t) : null, avg_pct: a ? Math.round((a.sum / a.n) * 10) / 10 : null };
  }).filter((c) => c.students || c.sections);

  const [people, staffDay, leaveDay, leaveWaiting, vacancies] = await Promise.all([
    rows<{ id: string; roles: { name: string; display_name: string } | { name: string; display_name: string }[] | null }>((a, b) => supabaseAdmin.from("user_profiles").select("id, roles:role_id!inner(name, display_name)").eq("institution_id", inst).eq("status", "active").not("roles.name", "in", STAFFLESS).order("id").range(a, b)),
    rows<{ status: string }>((a, b) => supabaseAdmin.from("staff_attendance").select("status").eq("institution_id", inst).eq("att_date", now).order("staff_id").range(a, b)),
    count(head("leave_requests", inst).eq("status", "Approved").lte("from_date", now).gte("to_date", now)),
    count(head("leave_requests", inst).eq("status", "Pending")),
    has("hr_payroll") ? count(head("hr_vacancies", inst).not("stage", "in", "(Filled,Rejected)")) : Promise.resolve(0),
  ]);
  const roles = new Map<string, { role: string; label: string; count: number }>();
  for (const p of people) { const r = one(p.roles); if (!r) continue; const x = roles.get(r.name) ?? { role: r.name, label: r.display_name, count: 0 }; x.count++; roles.set(r.name, x); }
  const staff = { total: people.length, teachers: sum([...roles.values()].filter((r) => TEACHERS.includes(r.role)), (r) => r.count), present: staffDay.filter((s) => PRESENT.includes(s.status)).length, on_leave: leaveDay, leave_waiting: leaveWaiting, vacancies, by_role: [...roles.values()] };

  let payroll: Facts["payroll"] = null;
  if (has("payroll", "hr_payroll")) {
    const r = check(await supabaseAdmin.from("pay_runs").select("month, status, staff, gross, net").eq("institution_id", inst).order("month", { ascending: false }).limit(1)) as NonNullable<Facts["payroll"]>[];
    payroll = r[0] ? { ...r[0], gross: Number(r[0].gross), net: Number(r[0].net) } : null;
  }

  let fees: Facts["fees"] = null;
  let books: Facts["books"] = null;
  if (has("fees")) {
    const [all, paid, chart] = await Promise.all([
      everyone(inst),
      rows<{ total: number; paid_on: string }>((a, b) => supabaseAdmin.from("fee_payments").select("total, paid_on").eq("institution_id", inst).eq("status", "Paid").gte("paid_on", ys).order("id").range(a, b)),
      // the accounts books write a starting chart on first use, so a school that never opened them is left alone
      count(head("acc_accounts", inst)),
    ]);
    const months = new Map<string, number>();
    for (const p of paid) months.set(p.paid_on.slice(0, 7), (months.get(p.paid_on.slice(0, 7)) ?? 0) + p.total);
    fees = { annual: all.agg.annual, collected: sum(paid, (p) => p.total), pending: all.agg.pending, owe_now: all.agg.owe_now, overdue: all.agg.overdue, overdue_students: all.agg.overdue_students, months: [...months].sort().map(([month, total]) => ({ month, total })) };
    if (chart) {
      const s = await statements(inst); const ie = s.income_exp, b = s.balance_sheet;
      books = { income: ie.total_income, spending: ie.total_expenditure, surplus: ie.surplus, income_lines: ie.income, expense_lines: ie.expenses, concessions: Math.abs(ie.concessions), assets: b.assets, liabilities: b.liabilities, funds: b.fund };
    }
  }

  let syllabus: Facts["syllabus"] = null;
  if (has("academics")) {
    const ch = await rows<{ periods: number; status: string }>((a, b) => supabaseAdmin.from("curriculum_chapters").select("periods, status").eq("institution_id", inst).order("id").range(a, b));
    if (ch.length) syllabus = { done: sum(ch.filter((c) => c.status === "Completed"), (c) => c.periods), planned: sum(ch, (c) => c.periods) };
  }

  let admissions: Facts["admissions"] = null;
  if (has("admissions", "online_admissions")) {
    const [enq, apps, seats] = await Promise.all([
      count(head("adm_enquiries", inst).gte("created_at", ys)),
      rows<{ status: string }>((a, b) => supabaseAdmin.from("adm_applications").select("status").eq("institution_id", inst).gte("applied_on", ys).order("id").range(a, b)),
      supabaseAdmin.from("adm_class_rules").select("seats").eq("institution_id", inst),
    ]);
    const n = (...s: string[]) => apps.filter((x) => s.includes(x.status)).length;
    admissions = { enquiries: enq, applications: apps.length, approved: n("Approved", "Allocated"), admitted: n("Allocated"), rejected: n("Rejected"), seats: sum(check(seats) as { seats: number }[], (x) => x.seats) };
  }

  let transport: Facts["transport"] = null;
  if (has("transport")) {
    const [riders, routes, vehicles, vdocs, drivers] = await Promise.all([
      count(head("tr_allocations", inst)),
      count(head("tr_routes", inst).eq("status", "Active")),
      count(head("tr_vehicles", inst)),
      supabaseAdmin.from("tr_vehicle_docs").select("valid_until").eq("institution_id", inst).not("valid_until", "is", null),
      supabaseAdmin.from("tr_drivers").select("licence_until").eq("institution_id", inst).eq("status", "Active"),
    ]);
    const dates = [...(check(vdocs) as { valid_until: string }[]).map((d) => d.valid_until), ...(check(drivers) as { licence_until: string | null }[]).map((d) => d.licence_until).filter((d): d is string => !!d)];
    transport = { riders, routes, vehicles, expired: dates.filter((d) => d < now).length, expiring: dates.filter((d) => d >= now && d <= daysFrom(30)).length };
  }

  let hostel: Facts["hostel"] = null;
  if (has("hostel")) {
    const [residents, beds, open, overdue] = await Promise.all([
      count(head("hostel_allocations", inst).neq("status", "Vacated")),
      count(head("hostel_beds", inst)),
      count(head("hostel_complaints", inst).neq("status", "Resolved")),
      count(head("hostel_complaints", inst).neq("status", "Resolved").lt("due_at", new Date().toISOString())),
    ]);
    hostel = { residents, beds, open, overdue };
  }

  let library: Facts["library"] = null;
  if (has("library")) {
    const [issued, overdue] = await Promise.all([count(head("lib_issues", inst).eq("status", "Issued")), count(head("lib_issues", inst).eq("status", "Issued").lt("due_on", now))]);
    library = { issued, overdue };
  }

  let store: Facts["store"] = null;
  if (has("inventory")) {
    const items = await rows<{ name: string; in_stock: number; reorder_at: number; unit_price: number }>((a, b) => supabaseAdmin.from("inv_items").select("name, in_stock, reorder_at, unit_price").eq("institution_id", inst).order("id").range(a, b));
    const low = items.filter((i) => i.reorder_at > 0 && i.in_stock <= i.reorder_at);
    store = { items: items.length, low: low.length, value: sum(items, (i) => i.in_stock * i.unit_price), low_names: low.slice(0, 3).map((i) => i.name) };
  }

  let gate: Facts["gate"] = null;
  if (has("visitors")) {
    const [passes, waiting] = await Promise.all([count(head("gate_passes", inst).eq("pass_date", now)), count(head("gate_passes", inst).eq("status", "Pending approval"))]);
    gate = { passes_today: passes, waiting };
  }

  const ratings = await rows<{ rating: number }>((a, b) => supabaseAdmin.from("parent_feedback").select("rating").eq("institution_id", inst).not("rating", "is", null).gte("raised_on", daysFrom(-365)).order("id").range(a, b));
  const satisfaction = ratings.length ? { average: Math.round((sum(ratings, (r) => r.rating) / ratings.length) * 10) / 10, answers: ratings.length } : null;

  // decisions waiting in the school: counted, never decided here
  const waiting = await Promise.all([
    leaveWaiting,
    has("fees") ? count(head("fee_concessions", inst).in("status", ["Pending", "Under review"])) : 0,
    has("fees") ? count(head("fee_expenses", inst).eq("status", "Pending")) : 0,
    has("academics") ? count(head("lesson_plans", inst).eq("status", "Submitted")) : 0,
    has("exams") ? count(head("report_card_runs", inst).eq("status", "Generated")) : 0,
    has("hr_payroll") ? count(head("hr_vacancies", inst).eq("stage", "Requested")) : 0,
    gate?.waiting ?? 0,
  ]);

  const principals = people.filter((p) => one(p.roles)?.name === "Principal").map((p) => p.id);
  const principalLeave = principals.length ? await count(head("leave_requests", inst).eq("status", "Pending").in("profile_id", principals)) : 0;

  return { principal_leave: principalLeave, year: year?.name ?? "", year_start: ys, students: enrolled.length, capacity: sum(S, (s) => s.capacity), classes, attendance, staff, payroll, fees, books, exam, syllabus, admissions, transport, hostel, library, store, gate, satisfaction, approvals: sum(waiting, (n) => n) };
}

export interface Row { m: Member; f: Facts }
export const gather = (list: Member[]): Promise<Row[]> => Promise.all(list.map(async (m) => ({ m, f: await facts(m) })));
