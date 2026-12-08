import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import * as dash from "./dashboard.service";
import { everyone } from "./fees2.service";
import { yearStart } from "./fees.service";
import { getRules } from "./attendance.service";

/**
 * The School Admin dashboard's figures from the school's own records: attendance, fees, staff, admissions and the
 * calendar. A figure is only worked out when the school's plan has the module and the person's role may see it;
 * otherwise it is reported as unavailable, never as zero.
 */
export interface Viewer { role: string; modules: string[] }
const LEADERS = ["SuperAdmin", "InstitutionAdmin", "Chairman", "Principal", "VicePrincipal"];
const FINANCE = [...LEADERS, "Accountant", "Registrar"];
const ADMISSIONS = [...LEADERS, "AdmissionsHead", "Registrar", "Receptionist"];
const has = (v: Viewer, ...codes: string[]) => v.role === "SuperAdmin" || codes.some((c) => v.modules.includes(c));
export const seesFees = (v: Viewer) => FINANCE.includes(v.role) && has(v, "fees");
export const seesAdmissionNames = (v: Viewer) => ADMISSIONS.includes(v.role);

const PRESENT = ["P", "L", "H"];
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.");
const one = <T>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? (v[0] ?? null) : (v ?? null));
const name = (p: { first_name?: string | null; last_name?: string | null } | null) => (p ? `${p.first_name ?? ""} ${p.last_name ?? ""}`.trim() : "");
const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

type Res<T> = PromiseLike<{ data: T[] | null; error: { code?: string; message: string } | null }>;
/** Every row, a thousand at a time: the database hands out no more than that in one go. */
async function every<T>(query: (from: number, to: number) => Res<unknown>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; from < 200_000; from += 1000) {
    const rows = (check(await query(from, from + 999)) ?? []) as T[];
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}

async function pickYear(inst: string, id?: string) {
  const years = await dash.listYears(inst);
  return { years, year: years.find((y) => y.id === id) ?? years.find((y) => y.is_current) ?? years[0] ?? null };
}

// ═════════════ attendance ═════════════
interface Rec { student_id: string; section_id: string | null; att_date: string; status: string; marked_by: string | null }
const records = (inst: string, from: string, to: string) => every<Rec>((a, b) => supabaseAdmin.from("attendance_records").select("student_id, section_id, att_date, status, marked_by").eq("institution_id", inst).gte("att_date", from).lte("att_date", to).order("att_date").order("student_id").range(a, b));
/** Present, late and half days out of the days a student was expected (approved leave is left out). */
const share = (rows: Rec[]) => { const counted = rows.filter((r) => r.status !== "V"); return pct(counted.filter((r) => PRESENT.includes(r.status)).length, counted.length); };

async function classSections(inst: string, yearId: string | null) {
  const [g, s] = await Promise.all([
    supabaseAdmin.from("grades").select("id, name, sort_order").eq("institution_id", inst).eq("is_active", true).order("sort_order"),
    yearId ? supabaseAdmin.from("sections").select("id, name, grade_id").eq("institution_id", inst).eq("academic_year_id", yearId) : Promise.resolve({ data: [], error: null }),
  ]);
  const grades = (check(g) ?? []) as { id: string; name: string; sort_order: number }[];
  const sections = ((check(s) ?? []) as { id: string; name: string; grade_id: string }[]).map((x) => ({ ...x, label: `${grades.find((q) => q.id === x.grade_id)?.name ?? ""} ${x.name}`.trim(), order: grades.find((q) => q.id === x.grade_id)?.sort_order ?? 0 }))
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  return { grades, sections };
}

function dayFigures(rows: Rec[], grades: { id: string; name: string }[], sections: { id: string; grade_id: string; label: string }[]) {
  const gradeOf = new Map(sections.map((s) => [s.id, s.grade_id]));
  const marked = new Set(rows.map((r) => r.section_id));
  const present = rows.filter((r) => PRESENT.includes(r.status)).length;
  return {
    recorded: rows.length, present, absent: rows.filter((r) => r.status === "A").length, late: rows.filter((r) => r.status === "L").length, leave: rows.filter((r) => r.status === "V").length,
    pct: share(rows), not_marked: sections.filter((s) => !marked.has(s.id)).map((s) => s.label),
    by_class: grades.map((g) => ({ label: g.name, pct: share(rows.filter((r) => r.section_id && gradeOf.get(r.section_id) === g.id)) })),
  };
}

/** Students absent on each of their latest three or more school days. Names only: contacts stay on the student pages. */
async function longAbsent(inst: string, sections: { id: string; label: string }[]) {
  const rows = (await records(inst, daysAgo(14), today())).reverse();
  const byKid = new Map<string, Rec[]>();
  for (const r of rows) { if (r.status === "V" || r.status === "H") continue; const l = byKid.get(r.student_id) ?? []; l.push(r); byKid.set(r.student_id, l); }
  const out: { id: string; days: number; section: string | null }[] = [];
  for (const [id, l] of byKid) { let n = 0; for (const r of l) { if (r.status !== "A") break; n++; } if (n >= 3) out.push({ id, days: n, section: l[0].section_id }); }
  const top = out.sort((a, b) => b.days - a.days).slice(0, 20);
  if (!top.length) return [];
  const st = (check(await supabaseAdmin.from("students").select("id, first_name, last_name").eq("institution_id", inst).in("id", top.map((x) => x.id))) ?? []) as { id: string; first_name: string; last_name: string }[];
  return top.map((x) => ({ id: x.id, days: x.days, name: name(st.find((s) => s.id === x.id) ?? null) || "Student", class_label: sections.find((s) => s.id === x.section)?.label ?? "" }));
}

export async function attendance(inst: string, yearId?: string, date?: string) {
  const day = date ? isoDay.parse(date) : today();
  const { years, year } = await pickYear(inst, yearId);
  const { grades, sections } = await classSections(inst, year?.id ?? null);
  const [onDay, inYear, enrol] = await Promise.all([
    records(inst, day, day),
    year ? records(inst, year.start_date, year.end_date) : Promise.resolve([] as Rec[]),
    year ? every<{ section_id: string | null }>((a, b) => supabaseAdmin.from("student_enrollments").select("section_id").eq("institution_id", inst).eq("academic_year_id", year.id).eq("status", "Active").order("id").range(a, b)) : Promise.resolve([]),
  ]);
  const markers = [...new Set(onDay.map((r) => r.marked_by).filter((x): x is string => !!x))];
  const people = markers.length ? ((check(await supabaseAdmin.from("user_profiles").select("id, first_name, last_name").eq("institution_id", inst).in("id", markers)) ?? []) as { id: string; first_name: string; last_name: string }[]) : [];
  const months = new Map<string, Rec[]>();
  for (const r of inYear) { const k = r.att_date.slice(0, 7); const l = months.get(k) ?? []; l.push(r); months.set(k, l); }
  const figures = dayFigures(onDay, grades, sections);
  return {
    years, year, date: day, recorded: inYear.length > 0 || onDay.length > 0,
    day: figures,
    sections: sections.map((s) => {
      const rows = onDay.filter((r) => r.section_id === s.id);
      return { section: s.label, students: enrol.filter((e) => e.section_id === s.id).length, marked: rows.length > 0, present: rows.filter((r) => PRESENT.includes(r.status)).length, pct: share(rows), marked_by: name(people.find((p) => p.id === rows.find((r) => r.marked_by)?.marked_by) ?? null) };
    }),
    months: [...months.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([key, rows]) => ({ key, month: new Date(`${key}-01T00:00:00Z`).toLocaleDateString("en-IN", { month: "long", timeZone: "UTC" }), pct: share(rows), days: new Set(rows.map((r) => r.att_date)).size })),
    long_absent: await longAbsent(inst, sections),
  };
}

// ═════════════ fees ═════════════
async function feeFigures(inst: string) {
  const from = await yearStart(inst);
  const [all, paid] = await Promise.all([
    everyone(inst),
    every<{ total: number; paid_on: string }>((a, b) => supabaseAdmin.from("fee_payments").select("total, paid_on").eq("institution_id", inst).eq("status", "Paid").gte("paid_on", from).order("paid_on").order("id").range(a, b)),
  ]);
  const months = new Map<string, number>();
  for (const p of paid) months.set(p.paid_on.slice(0, 7), (months.get(p.paid_on.slice(0, 7)) ?? 0) + p.total);
  const collected = paid.reduce((n, p) => n + p.total, 0);
  return {
    collected, annual: all.agg.annual, pending: all.agg.pending, overdue: all.agg.overdue, overdue_students: all.agg.overdue_students, students: all.agg.students,
    pct: pct(collected, all.agg.annual),
    by_month: [...months.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, total]) => ({ label: new Date(`${k}-01T00:00:00Z`).toLocaleDateString("en-IN", { month: "short", timeZone: "UTC" }), total })),
  };
}

// ═════════════ staff today ═════════════
async function staffToday(inst: string) {
  const now = today();
  const [att, leave] = await Promise.all([
    supabaseAdmin.from("staff_attendance").select("staff_id, status").eq("institution_id", inst).eq("att_date", now).limit(1000),
    supabaseAdmin.from("leave_requests").select("profile_id").eq("institution_id", inst).eq("status", "Approved").lte("from_date", now).gte("to_date", now).limit(1000),
  ]);
  const rows = (check(att) ?? []) as { staff_id: string; status: string }[];
  return { marked: rows.length, present: rows.filter((r) => PRESENT.includes(r.status)).length, on_leave: new Set(((check(leave) ?? []) as { profile_id: string }[]).map((l) => l.profile_id)).size };
}
export async function staff(inst: string, q: { tab?: string; search?: string; type?: string }) {
  const [s, t] = await Promise.all([dash.staffStats(inst, q), staffToday(inst)]);
  return { ...s, today: t };
}

// ═════════════ main dashboard ═════════════
export async function overview(inst: string, yearId: string | undefined, viewer: Viewer) {
  const base = await dash.overview(inst, yearId);
  const { grades, sections } = await classSections(inst, base.year?.id ?? null);
  const now = today();
  const [onDay, teachers, fees, open, events] = await Promise.all([
    has(viewer, "attendance") ? records(inst, now, now) : null,
    staffToday(inst),
    seesFees(viewer) ? feeFigures(inst) : null,
    has(viewer, "admissions", "online_admissions") ? supabaseAdmin.from("adm_applications").select("id", { count: "exact", head: true }).eq("institution_id", inst).in("status", ["Under review", "Approved", "Returned", "Waitlisted"]) : null,
    supabaseAdmin.from("calendar_events").select("id, title, event_date, kind, audience").eq("institution_id", inst).eq("published", true).gte("event_date", now).order("event_date").limit(5),
  ]);
  return {
    ...base,
    attendance: onDay ? dayFigures(onDay, grades, sections) : null,
    teachers,
    fees,
    open_admissions: open ? open.count ?? 0 : null,
    coming_up: (check(events) ?? []) as { id: string; title: string; event_date: string; kind: string; audience: string }[],
  };
}

// ═════════════ KPI cards ═════════════
export interface Kpi { label: string; value: number | null; note: string }
export async function kpis(inst: string, yearId: string | undefined, viewer: Viewer) {
  const { years, year } = await pickYear(inst, yearId);
  const items: Kpi[] = [];
  const add = (label: string, value: number | null, note: string, empty = "Not recorded yet") => items.push({ label, value, note: value === null ? empty : note });

  const att = year && has(viewer, "attendance") ? await records(inst, year.start_date, year.end_date) : [];
  add("Attendance rate", share(att), "Student days present this year");

  const fees = seesFees(viewer) ? await feeFigures(inst) : null;
  const hidden = FINANCE.includes(viewer.role) ? "Not recorded yet" : "Shown to the school office";
  add("Fee collection rate", fees?.pct ?? null, "Collected out of the year's fees", hidden);
  add("On-time fee payment", fees ? pct(fees.students - fees.overdue_students, fees.students) : null, "Students with nothing overdue", hidden);

  add("Admissions vs target", null, "", "No admission target is set");
  let enquiry: number | null = null;
  if (year && has(viewer, "admissions", "online_admissions")) {
    const [e, a] = await Promise.all([
      supabaseAdmin.from("adm_enquiries").select("id", { count: "exact", head: true }).eq("institution_id", inst).gte("enquiry_date", year.start_date).lte("enquiry_date", year.end_date),
      supabaseAdmin.from("adm_applications").select("id", { count: "exact", head: true }).eq("institution_id", inst).eq("status", "Allocated").gte("applied_on", year.start_date).lte("applied_on", year.end_date),
    ]);
    enquiry = pct(a.count ?? 0, e.count ?? 0);
  }
  add("Enquiry to admission", enquiry === null ? null : Math.min(100, enquiry), "Admitted out of this year's enquiries");

  let pass: number | null = null; let exam = "";
  if (has(viewer, "exams")) {
    const exams = (check(await supabaseAdmin.from("exams").select("id, name, ends_on, exam_types:exam_type_id(max_marks)").eq("institution_id", inst).order("ends_on", { ascending: false }).limit(8)) ?? []) as unknown as { id: string; name: string; exam_types: { max_marks: number } | { max_marks: number }[] | null }[];
    const rules = exams.length ? await getRules(inst) : null;
    for (const e of exams) {
      const marks = await every<{ student_id: string; marks: number }>((a, b) => supabaseAdmin.from("exam_marks").select("student_id, marks").eq("institution_id", inst).eq("exam_id", e.id).eq("component", "Theory").eq("status", "Verified").not("marks", "is", null).order("id").range(a, b));
      if (!marks.length) continue;
      const max = one(e.exam_types)?.max_marks ?? 100;
      const worst = new Map<string, number>();
      for (const m of marks) worst.set(m.student_id, Math.min(worst.get(m.student_id) ?? 100, (Number(m.marks) / max) * 100));
      pass = pct([...worst.values()].filter((v) => v >= rules!.pass_mark).length, worst.size); exam = e.name; break;
    }
  }
  add("Pass rate (last exam)", pass, exam);

  const chapters = (check(await supabaseAdmin.from("curriculum_chapters").select("periods, status").eq("institution_id", inst).limit(20000)) ?? []) as { periods: number; status: string }[];
  add("Syllabus completed", pct(chapters.filter((c) => c.status === "Completed").reduce((n, c) => n + c.periods, 0), chapters.reduce((n, c) => n + c.periods, 0)), "Periods of finished chapters");

  const teach = year && has(viewer, "attendance", "hr_payroll") ? await every<{ status: string }>((a, b) => supabaseAdmin.from("staff_attendance").select("status").eq("institution_id", inst).gte("att_date", year.start_date).lte("att_date", year.end_date).order("att_date").order("staff_id").range(a, b)) : [];
  add("Teacher attendance", pct(teach.filter((t) => PRESENT.includes(t.status)).length, teach.filter((t) => t.status !== "V").length), "Staff days present this year");

  let app: number | null = null;
  if (has(viewer, "parent_app")) {
    const g = await every<{ login_status: string; user_profile_id: string | null }>((a, b) => supabaseAdmin.from("guardians").select("login_status, user_profile_id").eq("institution_id", inst).order("id").range(a, b));
    app = pct(g.filter((x) => x.user_profile_id && x.login_status !== "Inactive").length, g.length);
  }
  add("Parent app adoption", app, "Parents with a sign-in");

  const hw = has(viewer, "homework") ? ((check(await supabaseAdmin.from("homework").select("submitted_pct").eq("institution_id", inst).not("submitted_pct", "is", null).limit(20000)) ?? []) as { submitted_pct: number }[]) : [];
  add("Homework submitted", hw.length ? Math.round(hw.reduce((n, h) => n + h.submitted_pct, 0) / hw.length) : null, "Average across homework");

  return { years, year, items };
}

// ═════════════ admission overview ═════════════
const APPROVED = ["Approved", "Fee paid", "Registered", "Allocated"];
export async function admissions(inst: string, yearId: string | undefined, viewer: Viewer) {
  const { years, year } = await pickYear(inst, yearId);
  const on = has(viewer, "admissions", "online_admissions") && !!year;
  type Enq = { id: string; code: string; child: string; class_sought: string; parent_name: string; mobile: string | null; source: string; enquiry_date: string; status: string; who: { first_name: string; last_name: string } | { first_name: string; last_name: string }[] | null };
  type App = { id: string; code: string; child: string; class_sought: string; parent_name: string; mobile: string | null; source: string; applied_on: string; status: string; level: number; confirmed_at: string | null };
  const [E, A, tested] = on ? await Promise.all([
    every<Enq>((a, b) => supabaseAdmin.from("adm_enquiries").select("id, code, child, class_sought, parent_name, mobile, source, enquiry_date, status, who:counsellor(first_name, last_name)").eq("institution_id", inst).gte("enquiry_date", year!.start_date).lte("enquiry_date", year!.end_date).order("enquiry_date", { ascending: false }).order("id").range(a, b)),
    every<App>((a, b) => supabaseAdmin.from("adm_applications").select("id, code, child, class_sought, parent_name, mobile, source, applied_on, status, level, confirmed_at").eq("institution_id", inst).gte("applied_on", year!.start_date).lte("applied_on", year!.end_date).order("applied_on", { ascending: false }).order("id").range(a, b)),
    every<{ application_id: string }>((a, b) => supabaseAdmin.from("adm_interviews").select("application_id").eq("institution_id", inst).order("id").range(a, b)),
  ]) : [[], [], []] as [Enq[], App[], { application_id: string }[]];
  const names = seesAdmissionNames(viewer);
  const ids = new Set(A.map((a) => a.id));
  const approved = A.filter((a) => APPROVED.includes(a.status));
  const admitted = A.filter((a) => a.status === "Allocated" || a.confirmed_at);
  const family = (r: { parent_name: string; mobile: string | null }) => (names ? { parent: r.parent_name, mobile: r.mobile ?? "" } : { parent: "", mobile: "" });
  return {
    years, year, available: on, names,
    funnel: { enquiries: E.length, applications: A.length, tested: new Set(tested.map((t) => t.application_id).filter((id) => ids.has(id))).size, approved: approved.length, admitted: admitted.length },
    rejected: A.filter((a) => a.status === "Rejected").length,
    enquiries: names ? E.slice(0, 500).map((e) => ({ id: e.id, code: e.code, child: e.child, class_sought: e.class_sought, ...family(e), source: e.source, counsellor: name(one(e.who)), date: e.enquiry_date, status: e.status })) : [],
    applications: names ? A.slice(0, 500).map((a) => ({ id: a.id, code: a.code, child: a.child, class_sought: a.class_sought, ...family(a), source: a.source, date: a.applied_on, status: a.status === "Under review" ? `Level ${a.level} review` : a.status, raw: a.status })) : [],
  };
}
