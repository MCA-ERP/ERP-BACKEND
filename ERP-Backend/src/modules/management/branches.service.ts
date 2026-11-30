import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { getSettings, saveSettings } from "../school/settings.service";
import { pick, type Group, type Member } from "./access";
import { audit, tell, type Actor } from "./govern.service";
import { examMarks, examResult, facts, gather, one, pct, rows, sum, today } from "./facts";
import { strength } from "./planning.service";

/** The Branches and Academics pages: each member school's own records, side by side. */
async function heads(ids: string[]) {
  const [p, c] = await Promise.all([
    rows<{ institution_id: string; first_name: string; last_name: string }>((a, b) => supabaseAdmin.from("user_profiles").select("institution_id, first_name, last_name, roles:role_id!inner(name)").in("institution_id", ids).eq("status", "active").eq("roles.name", "Principal").order("id").range(a, b)),
    supabaseAdmin.from("campuses").select("institution_id, name, city, address, classes_offered, principal_name, is_main, opened_year").in("institution_id", ids).order("is_main", { ascending: false }),
  ]);
  const campuses = check(c) as { institution_id: string; name: string; city: string | null; address: string | null; classes_offered: string | null; principal_name: string | null; is_main: boolean; opened_year: number | null }[];
  return {
    campuses,
    head: (id: string) => { const x = p.find((q) => q.institution_id === id); return x ? `${x.first_name} ${x.last_name}`.trim() : campuses.find((q) => q.institution_id === id && q.principal_name)?.principal_name ?? ""; },
  };
}
const range = (names: string[]) => (!names.length ? "" : names.length === 1 ? names[0] : `${names[0]} – ${names[names.length - 1]}`);

// ═════════════ branch profiles ═════════════
export async function profiles(group: Group) {
  const ids = group.members.map((m) => m.id);
  const [R, H, history, routes, hostels] = await Promise.all([
    gather(group.members), heads(ids), Promise.all(group.members.map(strength)),
    supabaseAdmin.from("tr_routes").select("institution_id, name").in("institution_id", ids).eq("status", "Active").order("name"),
    supabaseAdmin.from("hostels").select("institution_id, name").in("institution_id", ids).eq("status", "Active").order("name"),
  ]);
  const names = (q: { data: unknown; error: { message: string } | null }, id: string) => (check(q) as { institution_id: string; name: string }[]).filter((x) => x.institution_id === id).map((x) => x.name);
  const years = [...new Set(history.flatMap((h) => h.map((y) => y.name)))].sort();
  return {
    items: R.map(({ m, f }) => {
      const c = H.campuses.find((x) => x.institution_id === m.id);
      return {
        id: m.id, label: m.label, area: c?.city || m.city, since: c?.opened_year ?? m.since, students: f.students, capacity: f.capacity, staff: f.staff.total,
        classes: c?.classes_offered || range(f.classes.map((x) => x.name)), head: H.head(m.id),
        routes: m.modules.includes("transport") ? names(routes, m.id) : [], hostels: m.modules.includes("hostel") ? names(hostels, m.id) : [],
      };
    }),
    strength: years.map((name) => {
      const split = group.members.map((m, n) => ({ label: m.short, students: history[n].find((y) => y.name === name)?.students ?? 0 }));
      return { year: name, total: sum(split, (s) => s.students), split };
    }),
  };
}

// ═════════════ scorecard ═════════════
/** Ahead: every target met. On track: all but one. Behind otherwise. Null when no target can be compared. */
export function standing(met: (boolean | null)[]): "Ahead" | "On track" | "Behind" | null {
  const set = met.filter((m): m is boolean => m !== null);
  if (!set.length) return null;
  const hit = set.filter(Boolean).length;
  return hit === set.length ? "Ahead" : hit >= set.length - 1 && hit > 0 ? "On track" : "Behind";
}
export async function scorecard(group: Group) {
  const R = await gather(group.members);
  const t = group.targets;
  const against = (v: number | null, target: number | null) => (v === null || target === null ? null : v >= target);
  const exams = [...new Set(R.map((r) => r.f.exam?.name).filter(Boolean))];
  return {
    targets: t, exam: exams.length === 1 ? exams[0]! : "Latest exam",
    items: R.map(({ m, f }) => {
      const fee = f.fees ? pct(f.fees.collected, f.fees.collected + f.fees.owe_now) : null;
      const attendance = f.attendance ? pct(sum(f.attendance.months, (x) => x.present), sum(f.attendance.months, (x) => x.total)) : null;
      const average = f.exam?.average ?? null;
      return { id: m.id, label: m.label, fee, attendance, average, capacity: pct(f.students, f.capacity), applications: f.admissions?.applications ?? null, overall: standing([against(fee, t.target_fee_pct), against(attendance, t.target_attendance_pct), against(average, t.target_average_pct)]) };
    }),
  };
}

// ═════════════ branch transfers: the School Admin's campus transfer records ═════════════
export async function transfers(group: Group) {
  const ids = group.members.map((m) => m.id);
  const found = await rows<{ id: string; institution_id: string; title: string; from_label: string | null; to_label: string | null; record_date: string; status: string; students: { first_name: string; last_name: string } | { first_name: string; last_name: string }[] | null }>(
    (a, b) => supabaseAdmin.from("stu_records").select("id, institution_id, title, from_label, to_label, record_date, status, students:student_id(first_name, last_name)").in("institution_id", ids).eq("kind", "transfer_campus").order("record_date", { ascending: false }).order("id").range(a, b));
  return {
    items: found.map((r) => { const s = one(r.students); return { id: r.id, school: group.members.find((m) => m.id === r.institution_id)?.label ?? "", student: s ? `${s.first_name} ${s.last_name}`.trim() : "", from: r.from_label ?? "", to: r.to_label ?? "", reason: r.title, requested: r.record_date, status: r.status }; }),
  };
}

// ═════════════ branch details and configuration ═════════════
export const CONFIG = ["share_fee", "share_timetable", "separate_receipts", "transfer_between"] as const;
type Config = Record<(typeof CONFIG)[number], boolean>;
export async function settings(group: Group) {
  const ids = group.members.map((m) => m.id);
  const [R, H, saved] = await Promise.all([gather(group.members), heads(ids), Promise.all(group.members.map((m) => getSettings(m.id, "campus")))]);
  const config = saved as unknown as Config[];
  return {
    campuses: R.flatMap(({ m, f }) => {
      const own = H.campuses.filter((c) => c.institution_id === m.id);
      const base = { school_id: m.id, school: m.label, status: m.status, students: f.students, classes: range(f.classes.map((c) => c.name)), head: H.head(m.id) };
      if (own.length <= 1) return [{ ...base, id: m.id, campus: m.label, area: own[0]?.city || own[0]?.address || m.city, classes: own[0]?.classes_offered || base.classes }];
      // a school with several campuses of its own shows each; students are counted for the school
      return own.map((c, n) => ({ ...base, id: `${m.id}:${n}`, campus: `${m.label} · ${c.name}`, area: c.city || c.address || "", classes: c.classes_offered || "", students: n ? null : f.students, head: c.principal_name || (c.is_main ? base.head : "") }));
    }),
    // on only when every school has it on; "mixed" lists the settings the schools differ on
    config: Object.fromEntries(CONFIG.map((k) => [k, config.every((c) => c[k])])) as Config,
    mixed: CONFIG.filter((k) => new Set(config.map((c) => c[k])).size > 1),
    schools: group.members.map((m) => m.label),
  };
}
/** Writes only the settings that were changed into each member school's own campus configuration. */
export async function saveConfig(group: Group, input: unknown, actor: Actor) {
  const flag = z.boolean().optional();
  const i = z.object({ share_fee: flag, share_timetable: flag, separate_receipts: flag, transfer_between: flag }).strict().parse(input);
  if (!Object.keys(i).length) throw new HttpError(400, "Nothing was changed.");
  const done: string[] = [];
  for (const m of group.members.filter((x) => x.writable)) {
    await saveSettings(m.id, "campus", i);
    await audit(actor, m, group, "MANAGEMENT campus configuration saved", i);
    await tell(actor, m, group, `Campus configuration changed by the group: ${Object.entries(i).map(([k, v]) => `${k.replace(/_/g, " ")} ${v ? "on" : "off"}`).join(", ")}`);
    done.push(m.label);
  }
  return { applied: done };
}

// ═════════════ academics ═════════════
interface Exam { id: string; name: string; starts_on: string; classes: string; exam_types: { max_marks: number } | { max_marks: number }[] | null }
async function testsOf(m: Member) {
  if (!m.modules.includes("exams")) return [];
  const f = await facts(m);
  const [list, rule] = await Promise.all([
    supabaseAdmin.from("exams").select("id, name, starts_on, classes, exam_types:exam_type_id(max_marks)").eq("institution_id", m.id).gte("starts_on", f.year_start).lte("starts_on", today()).order("starts_on").limit(12),
    supabaseAdmin.from("academic_rules").select("pass_mark").eq("institution_id", m.id).maybeSingle(),
  ]);
  const pass = (check(rule) as { pass_mark: number } | null)?.pass_mark ?? 33;
  const out: { name: string; held: string; average: number; sat: number; passed: number }[] = [];
  for (const e of check(list) as unknown as Exam[]) {
    const marks = await examMarks(m.id, e.id);
    if (!marks.length) continue;
    const r = examResult(marks, one(e.exam_types)?.max_marks ?? 100, pass);
    out.push({ name: e.name, held: e.starts_on, average: r.average, sat: r.sat, passed: r.passed });
  }
  return out;
}
export async function academics(group: Group, school?: unknown) {
  const list = pick(group, school);
  const [R, tests, cards] = await Promise.all([
    gather(list), Promise.all(list.map(testsOf)),
    Promise.all(list.map(async (m) => {
      if (!m.modules.includes("exams")) return null;
      const f = await facts(m);
      const found = await rows<{ term: string }>((a, b) => supabaseAdmin.from("holistic_cards").select("term").eq("institution_id", m.id).gte("updated_at", f.year_start).order("student_id").order("term").range(a, b));
      return { students: f.students, term1: found.filter((c) => c.term === "Term 1").length, term2: found.filter((c) => c.term === "Term 2").length };
    })),
  ]);
  const names = [...new Set(tests.flat().sort((a, b) => (a.held < b.held ? -1 : 1)).map((t) => t.name))];
  const latest = names[names.length - 1];
  const months = [...new Set(R.flatMap((r) => r.f.attendance?.months.map((x) => x.month) ?? []))].sort();
  const share = (p: number, t: number) => pct(p, t);
  return {
    schools: list.map((m) => m.label),
    tests: names.map((name) => ({ name, held: tests.flat().filter((t) => t.name === name).map((t) => t.held).sort()[0], by: tests.map((l) => l.find((t) => t.name === name)?.average ?? null) })),
    pass: latest ? { exam: latest, rows: list.map((m, n) => { const t = tests[n].find((x) => x.name === latest); return { label: m.label, pct: t ? pct(t.passed, t.sat) : null }; }) } : null,
    attendance: months.map((month) => {
      const found = R.map((r) => r.f.attendance?.months.find((x) => x.month === month));
      return { month, whole: share(sum(found, (x) => x?.present), sum(found, (x) => x?.total)), by: found.map((x) => (x ? share(x.present, x.total) : null)) };
    }),
    cards: list.map((m, n) => ({ label: m.label, ...(cards[n] ?? { students: null, term1: null, term2: null }) })),
  };
}
