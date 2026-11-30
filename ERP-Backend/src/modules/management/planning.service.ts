import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { member, type Group, type Member } from "./access";
import { audit, tell, type Actor } from "./govern.service";
import { gather, one, pct, rows, sum, today, type Row } from "./facts";
import { institutionsOf } from "./views.service";
import { ROLES, ROLE_KEYS, SCOPE_LABEL, type RoleKey, type Scope } from "./roles";

/**
 * The group's own planning records: staff moves, access by role, trustee statements and consolidation, capital
 * projects and seats, shared services, central contracts, the approval matrix and yearly targets. No school portal
 * keeps these, so they are entered here. Every row belongs to the signed-in person's group, every school named in one
 * is checked against the group's schools, and every change is written to the audit log.
 */
const text = (min: number, max: number, message: string) => z.string().trim().min(min, message).max(max);
const uid = z.string().uuid("Invalid id.");
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a date.");
const money = z.number().int().min(0).max(100_000_000_000);
const percent = z.number().int().min(0).max(100);

/** A change to the group's own records: one audit row for each school it concerns, or one for the group. */
async function log(actor: Actor, group: Group, schools: Member[], action: string, data: Record<string, unknown>) {
  if (schools.length) { for (const m of schools) await audit(actor, m, group, action, data); return; }
  check(await supabaseAdmin.from("audit_logs").insert({ actor_id: actor.profile, actor_email: actor.email, institution_id: null, action, entity_name: "management", entity_id: group.id, new_data: { group: group.name, ...data }, ip_address: actor.ip }).select("id"));
}
/** Tells each school that can be written to, through its help desk. */
async function announce(actor: Actor, group: Group, schools: Member[], subject: string) {
  for (const m of schools.filter((x) => x.writable)) await tell(actor, m, group, subject);
}
const institutionNames = (group: Group) => [...new Set(group.members.map((m) => m.institution))];
const schoolsOf = (group: Group, institution: string) => (institution ? group.members.filter((m) => m.institution === institution) : group.members);
function institution(group: Group, name: string) {
  if (name && !institutionNames(group).includes(name)) throw new HttpError(403, "That institution is not in your education group.");
  return name;
}
async function owned(table: string, group: Group, id: string, columns = "id") {
  const r = check(await supabaseAdmin.from(table).select(columns).eq("id", id).eq("group_id", group.id).maybeSingle()) as unknown as Record<string, unknown> | null;
  if (!r) throw new HttpError(404, "Not found.");
  return r;
}
export async function remove(table: "edu_projects" | "edu_shared_services" | "edu_contracts" | "edu_intercompany", group: Group, id: string, actor: Actor) {
  const r = await owned(table, group, id, "*");
  check(await supabaseAdmin.from(table).delete().eq("id", id).eq("group_id", group.id).select("id"));
  await log(actor, group, [], `MANAGEMENT ${table.replace("edu_", "").replace(/_/g, " ")} removed`, { record: r });
  return { ok: true };
}
/** Adds a record to a group table, or changes the one whose id is given. */
async function save(table: string, group: Group, id: string | undefined, row: Record<string, unknown>) {
  if (id) { await owned(table, group, id); check(await supabaseAdmin.from(table).update(row).eq("id", id).eq("group_id", group.id).select("id")); return; }
  check(await supabaseAdmin.from(table).insert({ ...row, group_id: group.id }).select("id"));
}

// ═════════════ staff movement ═════════════
export const MOVE_TYPES = ["Shared, part of the week", "Permanent transfer", "Guest lectures", "Temporary cover"] as const;
interface Move { id: string; staff_name: string; role_title: string; from_institution: string; to_institution: string; move_type: string; from_date: string; status: string }
export async function staffMoves(group: Group) {
  const ids = group.members.map((m) => m.id);
  const list = check(await supabaseAdmin.from("edu_staff_moves").select("id, staff_name, role_title, from_institution, to_institution, move_type, from_date, status").eq("group_id", group.id).in("from_institution", ids).in("to_institution", ids).order("from_date")) as Move[];
  const label = (id: string) => group.members.find((m) => m.id === id)?.short ?? "";
  return { schools: group.members.map((m) => ({ id: m.id, label: m.short })), types: [...MOVE_TYPES], items: list.map((x) => ({ ...x, from: label(x.from_institution), to: label(x.to_institution) })) };
}
export async function requestMove(group: Group, input: unknown, actor: Actor) {
  const i = z.object({ staff_name: text(2, 120, "Enter the staff member's name."), role_title: text(2, 80, "Enter the role."), from: uid, to: uid, move_type: z.enum(MOVE_TYPES), from_date: date }).strict().parse(input);
  const from = member(group, i.from), to = member(group, i.to);
  if (from.id === to.id) throw new HttpError(400, "Choose two different schools.");
  if (!from.writable || !to.writable) throw new HttpError(403, "A school with an expired subscription cannot be part of a move.");
  check(await supabaseAdmin.from("edu_staff_moves").insert({ group_id: group.id, staff_name: i.staff_name, role_title: i.role_title, from_institution: from.id, to_institution: to.id, move_type: i.move_type, from_date: i.from_date, requested_by: actor.profile }).select("id"));
  await log(actor, group, [from, to], "MANAGEMENT staff move requested", { staff: i.staff_name, from: from.label, to: to.label, type: i.move_type, from_date: i.from_date });
  await announce(actor, group, [from, to], `Staff move requested: ${i.staff_name} (${i.role_title}), ${from.short} to ${to.short}, ${i.move_type}`);
  return { ok: true };
}
export async function approveMove(group: Group, id: string, actor: Actor) {
  const m = (await owned("edu_staff_moves", group, id, "id, staff_name, role_title, from_institution, to_institution, move_type, from_date, status")) as unknown as Move;
  const from = member(group, m.from_institution), to = member(group, m.to_institution);
  if (m.status !== "Requested") throw new HttpError(409, "This move is already approved.");
  if (!from.writable || !to.writable) throw new HttpError(403, "A school with an expired subscription cannot be part of a move.");
  check(await supabaseAdmin.from("edu_staff_moves").update({ status: "Approved", approved_by: actor.profile, approved_at: new Date().toISOString() }).eq("id", id).eq("group_id", group.id).select("id"));
  await log(actor, group, [from, to], "MANAGEMENT staff move approved", { staff: m.staff_name, from: from.label, to: to.label });
  await announce(actor, group, [from, to], `Staff move approved: ${m.staff_name} (${m.role_title}), ${from.short} to ${to.short} from ${m.from_date}, ${m.move_type}. HR to record it.`);
  return { ok: true };
}

// ═════════════ access by role ═════════════
export async function accessByRole(group: Group) {
  const ids = group.members.map((m) => m.id);
  const [people, scopes, principals, campuses] = await Promise.all([
    supabaseAdmin.from("edu_group_members").select("role_key, user_profiles:profile_id(first_name, last_name, status)").eq("group_id", group.id),
    supabaseAdmin.from("edu_role_scopes").select("role_key, scope").eq("group_id", group.id),
    rows<{ id: string }>((a, b) => supabaseAdmin.from("user_profiles").select("id, roles:role_id!inner(name)").in("institution_id", ids).eq("status", "active").eq("roles.name", "Principal").order("id").range(a, b)),
    supabaseAdmin.from("campuses").select("principal_name").in("institution_id", ids),
  ]);
  const P = check(people) as unknown as { role_key: RoleKey; user_profiles: { first_name: string; last_name: string; status: string } | { first_name: string; last_name: string; status: string }[] | null }[];
  const S = new Map((check(scopes) as { role_key: RoleKey; scope: Scope }[]).map((x) => [x.role_key, x.scope]));
  const who = (k: RoleKey) => P.filter((x) => (x.role_key ?? "chairman") === k).map((x) => one(x.user_profiles)).filter((p) => p?.status === "active").map((p) => `${p!.first_name} ${p!.last_name}`.trim()).join(", ");
  const heads = (check(campuses) as { principal_name: string | null }[]).filter((c) => c.principal_name).length;
  const roles: { key: string; role: string; scope: string; options: { value: string; label: string }[]; modules: string; who: string; fixed: boolean }[] = ROLE_KEYS.map((k) => {
    const r = ROLES[k];
    return { key: k as string, role: r.label, scope: S.get(k) ?? r.scope, options: r.scopes.map((s) => ({ value: s as string, label: SCOPE_LABEL[s] })), modules: r.modules, who: who(k), fixed: r.scopes.length < 2 };
  });
  // school roles sign in to their school's own portal, so their reach is never wider than that school
  const school = (key: string, role: string, scope: string, modules: string, count: number, noun: string) => ({ key, role, scope: key, options: [{ value: key, label: scope }], modules, who: count ? `${count} ${noun}${count === 1 ? "" : "s"}` : "", fixed: true });
  roles.splice(5, 0, school("principal", "Principal", "Own institution", "Everything in their institution", principals.length, "principal"), school("campus", "Campus head", "Own campus", "Day-to-day, attendance, students, parents", heads, "campus head"));
  return { roles };
}
export async function setScope(group: Group, input: unknown, actor: Actor) {
  const i = z.object({ role: z.enum(ROLE_KEYS), scope: z.enum(["group", "schools", "colleges", "entity"]) }).strict().parse(input);
  const r = ROLES[i.role];
  if (r.scopes.length < 2 || !r.scopes.includes(i.scope)) throw new HttpError(400, "That role cannot be given this reach.");
  check(await supabaseAdmin.from("edu_role_scopes").upsert({ group_id: group.id, role_key: i.role, scope: i.scope, changed_by: actor.profile, changed_at: new Date().toISOString() }, { onConflict: "group_id,role_key" }).select("role_key"));
  await log(actor, group, group.members, "MANAGEMENT access changed", { role: r.label, can_see: SCOPE_LABEL[i.scope] });
  return { ok: true };
}

// ═════════════ consolidation and trustee statements ═════════════
interface Entity { id: string; name: string; kind: string; pan: string; reg_valid_to: number | null; audit_year: string; audit_status: string | null; audit_due: string | null; spent_pct: number | null }
interface Inter { id: string; kind: string; from_entity: string; to_entity: string; what: string; from_amount: number; to_amount: number; on_date: string }
const CASH = /cash|bank/i;
export async function consolidation(group: Group) {
  const [R, ent, inter] = await Promise.all([
    gather(group.members),
    supabaseAdmin.from("edu_legal_entities").select("id, name, kind, pan, reg_valid_to, audit_year, audit_status, audit_due, spent_pct").eq("group_id", group.id).order("name"),
    supabaseAdmin.from("edu_intercompany").select("id, kind, from_entity, to_entity, what, from_amount, to_amount, on_date").eq("group_id", group.id).order("on_date"),
  ]);
  const E = (check(ent) as Entity[]).filter((e) => R.some((r) => r.m.entity_id === e.id) || group.scope === "group");
  const columns: { id: string | null; name: string; rows: Row[] }[] = [...E.map((e) => ({ id: e.id as string | null, name: e.name, rows: R.filter((r) => r.m.entity_id === e.id) })), { id: null, name: "No legal entity", rows: R.filter((r) => !r.m.entity_id) }].filter((c) => c.rows.length);
  const from = R.map((r) => r.f.year_start).sort()[0] ?? today();
  const items = (check(inter) as Inter[]).filter((x) => E.some((e) => e.id === x.from_entity) && E.some((e) => e.id === x.to_entity)).map((x) => ({ ...x, from_amount: Number(x.from_amount), to_amount: Number(x.to_amount) }));
  // only what both sides agree on is removed; a difference stays in the totals until the books match
  const agreed = (x: Inter) => Math.min(x.from_amount, x.to_amount);
  const year = items.filter((x) => x.kind !== "Loan" && x.on_date >= from);
  const eliminated = sum(year, agreed), loans = sum(items.filter((x) => x.kind === "Loan"), agreed);

  type Key = "income_lines" | "expense_lines" | "assets" | "liabilities" | "funds";
  const lines = (key: Key) => [...new Set(R.flatMap((r) => r.f.books?.[key].map((l) => l.name) ?? []))].sort().map((name) => {
    const by = columns.map((c) => sum(c.rows, (r) => sum(r.f.books?.[key].filter((l) => l.name === name) ?? [], (l) => l.amount)));
    return { name, by, eliminated: 0, total: sum(by, (n) => n) };
  });
  const between = (name: string, amount: number) => (amount ? [{ name, by: columns.map(() => null as number | null), eliminated: -amount, total: -amount }] : []);
  const income = [...lines("income_lines"), ...between("Less: income between entities", eliminated)];
  const expenses = [...lines("expense_lines"), ...between("Less: expenses between entities", eliminated)];
  const totalOf = (r: Row[], f: (b: NonNullable<Row["f"]["books"]>) => number) => sum(r, (x) => (x.f.books ? f(x.f.books) : 0));
  const surplusBy = columns.map((c) => totalOf(c.rows, (b) => b.surplus));
  const owns = [...lines("assets"), ...between("Less: loans between entities", loans)];
  const funds = [...lines("funds"), { name: "Surplus for the year", by: surplusBy, eliminated: 0, total: sum(surplusBy, (n) => n) }];
  const owes = [...funds, ...lines("liabilities"), ...between("Less: loans between entities", loans)];
  const total = (list: { total: number }[]) => sum(list, (x) => x.total);
  const spending = total(expenses), gross = total(income);
  const nameOfEntity = (id: string) => E.find((e) => e.id === id)?.name ?? "";
  return {
    from, as_on: today(), columns: columns.map((c) => c.name), has_books: R.some((r) => r.f.books), without_books: R.filter((r) => !r.f.books).map((r) => r.m.label),
    tiles: { income: gross, spending, surplus: gross - spending, surplus_pct: pct(gross - spending, gross), eliminated: eliminated },
    income, expenses, surplus: { by: surplusBy, total: gross - spending },
    balance: {
      total_assets: total(owns), cash: sum(lines("assets").filter((l) => CASH.test(l.name)), (l) => l.total), months_of_spending: spending ? Math.round((sum(lines("assets").filter((l) => CASH.test(l.name)), (l) => l.total) / (spending / monthsSince(from))) * 10) / 10 : null,
      receivables: R.some((r) => r.f.fees) ? sum(R, (r) => r.f.fees?.owe_now) : null, funds: total(funds), owns, owes,
    },
    entities: E.map((e) => ({ id: e.id, name: e.name })),
    items: items.map((x) => ({ ...x, from_name: nameOfEntity(x.from_entity), to_name: nameOfEntity(x.to_entity), matched: x.from_amount === x.to_amount, difference: Math.abs(x.from_amount - x.to_amount) })),
    trustees: E.map((e) => {
      const mine = R.filter((r) => r.m.entity_id === e.id);
      const books = mine.some((r) => r.f.books);
      return { ...e, runs: [...new Set(mine.map((r) => r.m.short))].join(", "), income: books ? totalOf(mine, (b) => b.income) : null, spending: books ? totalOf(mine, (b) => b.spending) : null, surplus: books ? totalOf(mine, (b) => b.surplus) : null };
    }),
  };
}
const monthsSince = (from: string) => { const a = new Date(`${from}T00:00:00Z`), b = new Date(`${today()}T00:00:00Z`); return Math.max(1, (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + b.getUTCMonth() - a.getUTCMonth() + 1); };

export async function saveEntity(group: Group, id: string, input: unknown, actor: Actor) {
  const i = z.object({ pan: z.string().trim().toUpperCase().regex(/^([A-Z]{5}\d{4}[A-Z])?$/, "A PAN has 5 letters, 4 digits and a letter."), reg_valid_to: z.number().int().min(2000).max(2100).nullable(), audit_year: z.string().trim().max(12), audit_status: z.preprocess((v) => (v === "" ? null : v), z.enum(["Due", "Filed"]).nullable()), audit_due: date.nullable(), spent_pct: percent.nullable() }).strict().parse(input);
  await owned("edu_legal_entities", group, id);
  check(await supabaseAdmin.from("edu_legal_entities").update(i).eq("id", id).eq("group_id", group.id).select("id"));
  await log(actor, group, [], "MANAGEMENT trustee details saved", { entity: id, audit: i.audit_status, audit_year: i.audit_year });
  return { ok: true };
}
export async function saveIntercompany(group: Group, input: unknown, actor: Actor) {
  const i = z.object({ id: uid.optional(), kind: z.enum(["Loan", "Interest", "Shared services", "Other"]), from_entity: uid, to_entity: uid, what: text(3, 200, "Say what it is for."), from_amount: money, to_amount: money, on_date: date }).strict().parse(input);
  if (i.from_entity === i.to_entity) throw new HttpError(400, "Choose two different entities.");
  const mine = check(await supabaseAdmin.from("edu_legal_entities").select("id").eq("group_id", group.id).in("id", [i.from_entity, i.to_entity])) as unknown[];
  if (mine.length !== 2) throw new HttpError(403, "Both entities must belong to your education group.");
  const { id, ...row } = i;
  await save("edu_intercompany", group, id, id ? row : { ...row, created_by: actor.profile });
  await log(actor, group, [], "MANAGEMENT between-entity item saved", row);
  return { ok: true };
}

// ═════════════ capacity: demand, capital projects ═════════════
interface Project { id: string; title: string; institution_name: string; budget: number; spent: number; progress: number; milestone: string; milestone_on: string | null; status: string; loan_pct: number; adds_seats: number; ready_year: number | null; recovery_asked_on: string | null }
async function projectRows(group: Group) {
  const list = check(await supabaseAdmin.from("edu_projects").select("id, title, institution_name, budget, spent, progress, milestone, milestone_on, status, loan_pct, adds_seats, ready_year, recovery_asked_on").eq("group_id", group.id).order("created_at")) as Project[];
  const mine = institutionNames(group);
  return list.filter((p) => !p.institution_name || mine.includes(p.institution_name)).map((p) => ({ ...p, budget: Number(p.budget), spent: Number(p.spent) }));
}
export async function projects(group: Group) {
  const list = await projectRows(group);
  const budget = sum(list, (p) => p.budget);
  const loan = budget ? Math.round(sum(list, (p) => (p.budget * p.loan_pct) / 100) / budget * 100) : null;
  const label = (name: string) => (name ? institutionsShort(group, name) : "Group");
  return {
    institutions: institutionNames(group),
    tiles: { budget, count: list.length, spent: sum(list, (p) => p.spent), troubled: list.filter((p) => p.status === "At risk" || p.status === "Delayed").length, loan_pct: loan },
    items: list.map((p) => ({ ...p, where: label(p.institution_name) })),
  };
}
const institutionsShort = (group: Group, name: string) => { const l = group.members.filter((m) => m.institution === name); return l.length === 1 ? l[0].short : name; };
export async function saveProject(group: Group, input: unknown, actor: Actor) {
  const i = z.object({ id: uid.optional(), title: text(3, 160, "Name the project."), institution_name: z.string().trim().max(160), budget: money, spent: money, progress: percent, milestone: z.string().trim().max(120), milestone_on: date.nullable(), status: z.enum(["Planning", "On track", "At risk", "Delayed", "Completed"]), loan_pct: percent, adds_seats: z.number().int().min(0).max(100000), ready_year: z.number().int().min(2000).max(2100).nullable() }).strict().parse(input);
  institution(group, i.institution_name);
  const { id, ...row } = i;
  await save("edu_projects", group, id, row);
  await log(actor, group, [], "MANAGEMENT capital project saved", row);
  return { ok: true };
}
export async function askRecovery(group: Group, id: string, actor: Actor) {
  const p = (await owned("edu_projects", group, id, "id, title, institution_name, status")) as unknown as Project;
  institution(group, p.institution_name);
  if (p.status !== "At risk" && p.status !== "Delayed") throw new HttpError(409, "A recovery plan is asked for a project that is at risk or delayed.");
  const schools = schoolsOf(group, p.institution_name);
  check(await supabaseAdmin.from("edu_projects").update({ recovery_asked_on: today() }).eq("id", id).eq("group_id", group.id).select("id"));
  await log(actor, group, schools, "MANAGEMENT recovery plan requested", { project: p.title });
  await announce(actor, group, schools, `Recovery plan requested: ${p.title} (${p.status.toLowerCase()})`);
  return { ok: true, told: schools.filter((m) => m.writable).map((m) => m.label) };
}

/** Yearly growth from the enrolments of the last three academic years before this one; null when there are none. */
export function growthOf(byYear: number[]): number | null {
  const l = byYear.slice(-4);
  if (l.length < 2 || !l[0]) return null;
  return Math.pow(l[l.length - 1] / l[0], 1 / (l.length - 1)) - 1;
}
/** Students per academic year for each school, oldest first, up to the current year. */
export async function strength(m: Member) {
  const years = check(await supabaseAdmin.from("academic_years").select("id, name, start_date, is_current").eq("institution_id", m.id).order("start_date")) as { id: string; name: string; start_date: string; is_current: boolean }[];
  const now = years.find((y) => y.is_current)?.start_date ?? today();
  const upto = years.filter((y) => y.start_date <= now).slice(-5);
  const counts = await Promise.all(upto.map(async (y) => {
    const r = await supabaseAdmin.from("student_enrollments").select("id", { count: "exact", head: true }).eq("institution_id", m.id).eq("academic_year_id", y.id).not("status", "in", "(Left,Transferred)");
    check({ data: null, error: r.error });
    return { name: y.name, start: y.start_date, students: r.count ?? 0 };
  }));
  return counts.filter((c) => c.students > 0);
}
export async function demand(group: Group) {
  const [R, list, history] = await Promise.all([gather(group.members), projectRows(group), Promise.all(group.members.map(strength))]);
  const first = Math.max(...R.map((r) => Number(r.f.year_start.slice(0, 4))));
  const years = Array.from({ length: 6 }, (_, k) => first + k);
  const items = institutionsOf(R).map((i) => {
    const mine = group.members.map((m, n) => ({ m, h: history[n] })).filter((x) => x.m.institution === i.name);
    // only years every school of the institution has are compared
    const starts = mine.reduce<string[]>((acc, x, n) => (n ? acc.filter((y) => x.h.some((h) => h.start.slice(0, 4) === y)) : x.h.map((h) => h.start.slice(0, 4))), []);
    const g = growthOf(starts.map((y) => sum(mine, (x) => sum(x.h.filter((h) => h.start.slice(0, 4) === y), (h) => h.students))));
    return {
      name: i.name, code: i.code, growth: g === null ? null : Math.round(g * 1000) / 10,
      years: years.map((y, k) => ({
        year: y,
        students: k === 0 ? i.students : g === null ? null : Math.round(i.students * Math.pow(1 + g, k)),
        seats: i.capacity + sum(list.filter((p) => p.institution_name === i.name && p.ready_year !== null && p.ready_year <= y && p.ready_year > first), (p) => p.adds_seats),
      })),
    };
  });
  const short = items.map((i) => ({ code: i.code, year: i.years.find((y) => y.students !== null && y.seats > 0 && y.students > y.seats)?.year })).filter((x) => x.year);
  return { years, items, short };
}

// ═════════════ operating model: shared services ═════════════
type Basis = "Students" | "Staff" | "Admission seats" | "Bus riders" | "Equal shares";
interface Service { id: string; title: string; yearly_cost: number; yearly_saving: number; basis: Basis }
const measure: Record<Basis, (r: Row) => number> = { Students: (r) => r.f.students, Staff: (r) => r.f.staff.total, "Admission seats": (r) => r.f.admissions?.seats ?? 0, "Bus riders": (r) => r.f.transport?.riders ?? 0, "Equal shares": () => 1 };
/** Splits a cost over parts in proportion to their weights, in whole rupees that add up to the cost. */
export function apportion(cost: number, weights: number[]): (number | null)[] {
  const total = weights.reduce((a, b) => a + b, 0);
  if (!total) return weights.map(() => null);
  const out = weights.map((w) => Math.floor((cost * w) / total));
  let left = cost - out.reduce((a, b) => a + b, 0);
  for (let i = 0; left > 0; i = (i + 1) % out.length) if (weights[i]) { out[i]++; left--; }
  return out.map((v, i) => (weights[i] ? v : null));
}
export async function sharedServices(group: Group) {
  const [R, found] = await Promise.all([
    gather(group.all),
    supabaseAdmin.from("edu_shared_services").select("id, title, yearly_cost, yearly_saving, basis").eq("group_id", group.id).order("created_at"),
  ]);
  const all = [...new Set(group.all.map((m) => m.institution))];
  const visible = institutionNames(group);
  const codes = institutionsOf(R);
  const list = (check(found) as Service[]).map((s) => ({ ...s, yearly_cost: Number(s.yearly_cost), yearly_saving: Number(s.yearly_saving) }));
  const items = list.map((s) => {
    const shares = apportion(s.yearly_cost, all.map((n) => sum(R.filter((r) => r.m.institution === n), measure[s.basis])));
    return { ...s, shares: visible.map((n) => shares[all.indexOf(n)]) };
  });
  const cost = sum(items, (s) => s.yearly_cost);
  const spending = R.some((r) => r.f.books) ? sum(R, (r) => r.f.books?.spending) : null;
  return {
    columns: visible.map((n) => codes.find((c) => c.name === n)?.code ?? n), items,
    bases: Object.keys(measure),
    tiles: { cost, share_pct: spending ? pct(cost, spending) : null, saving: sum(items, (s) => s.yearly_saving), year: R[0]?.f.year ?? "" },
  };
}
export async function saveService(group: Group, input: unknown, actor: Actor) {
  const i = z.object({ id: uid.optional(), title: text(2, 120, "Name the service."), yearly_cost: money, yearly_saving: money, basis: z.enum(["Students", "Staff", "Admission seats", "Bus riders", "Equal shares"]) }).strict().parse(input);
  const { id, ...row } = i;
  await save("edu_shared_services", group, id, row);
  await log(actor, group, [], "MANAGEMENT shared service saved", row);
  return { ok: true };
}

// ═════════════ operating model: central procurement ═════════════
interface Contract { id: string; category: string; vendor: string; covers: string; value_year: number; saving_pct: number; valid_until: string; renewal_started_on: string | null }
const covered = (group: Group, covers: string) => group.members.filter((m) => covers === "All institutions" || m.kind === (covers === "All schools" ? "School" : "College"));
export async function contracts(group: Group) {
  const list = (check(await supabaseAdmin.from("edu_contracts").select("id, category, vendor, covers, value_year, saving_pct, valid_until, renewal_started_on").eq("group_id", group.id).order("category")) as Contract[]).map((c) => ({ ...c, value_year: Number(c.value_year), saving_pct: Number(c.saving_pct) }));
  const soon = new Date(Date.now() + 183 * 86_400_000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  const value = sum(list, (c) => c.value_year);
  return {
    covers: ["All institutions", "All schools", "All colleges"], items: list,
    tiles: { count: list.length, value, saving_pct: value ? Math.round((sum(list, (c) => c.value_year * c.saving_pct) / value) * 10) / 10 : null, due: list.filter((c) => c.valid_until <= soon).length },
  };
}
/** The vendor joins the supplier list of each covered school's store, so orders can be raised against it there. */
async function addSupplier(m: Member, c: { vendor: string; category: string }): Promise<boolean> {
  if (!m.writable || !m.modules.includes("inventory")) return false;
  const have = check(await supabaseAdmin.from("inv_suppliers").select("name").eq("institution_id", m.id)) as { name: string }[];
  if (have.some((s) => s.name.trim().toLowerCase() === c.vendor.trim().toLowerCase())) return false;
  check(await supabaseAdmin.from("inv_suppliers").insert({ institution_id: m.id, name: c.vendor, supplies: `${c.category} (group contract)`.slice(0, 160) }).select("id"));
  return true;
}
export async function saveContract(group: Group, input: unknown, actor: Actor) {
  const i = z.object({ id: uid.optional(), category: text(2, 100, "Enter the category."), vendor: text(2, 120, "Enter the vendor."), covers: z.enum(["All institutions", "All schools", "All colleges"]), value_year: money, saving_pct: z.number().min(0).max(100), valid_until: date }).strict().parse(input);
  const { id, ...row } = i;
  // a renewed contract (a later end date) is no longer being renewed
  const before = id ? ((await owned("edu_contracts", group, id, "id, valid_until")) as unknown as { valid_until: string }) : null;
  await save("edu_contracts", group, id, before && row.valid_until > before.valid_until ? { ...row, renewal_started_on: null } : row);
  const schools = covered(group, row.covers);
  const added: string[] = [];
  for (const m of schools) if (await addSupplier(m, row)) { added.push(m.label); await tell(actor, m, group, `Group contract: order ${row.category} from ${row.vendor} (added to your suppliers)`); }
  await log(actor, group, schools, "MANAGEMENT group contract saved", row);
  return { ok: true, suppliers_added: added };
}
export async function startRenewal(group: Group, id: string, actor: Actor) {
  const c = (await owned("edu_contracts", group, id, "id, category, vendor, covers, valid_until, renewal_started_on")) as unknown as Contract;
  if (c.renewal_started_on) throw new HttpError(409, "The renewal has already been started.");
  const schools = covered(group, c.covers);
  check(await supabaseAdmin.from("edu_contracts").update({ renewal_started_on: today() }).eq("id", id).eq("group_id", group.id).select("id"));
  await log(actor, group, schools, "MANAGEMENT contract renewal started", { category: c.category, vendor: c.vendor });
  await announce(actor, group, schools, `Contract renewal started: ${c.category} with ${c.vendor}, valid until ${c.valid_until}`);
  return { ok: true };
}

// ═════════════ operating model: approval matrix ═════════════
export const MATRIX_ROWS = [
  ["upto50k", "Up to ₹50,000", "Principal or campus head", "Institution accountant"], ["upto5l", "₹50,000 – ₹5 lakh", "Principal", "Group CFO"], ["upto50l", "₹5 lakh – ₹50 lakh", "Group CFO", "Group CEO"],
  ["above50l", "Above ₹50 lakh", "Group CEO", "Board of trustees"], ["capital", "Capital projects (any amount)", "Group CEO", "Board of trustees"], ["concession", "Fee concessions above 25%", "Principal", "Group CEO"],
] as const;
export const APPROVERS = ["Principal or campus head", "Principal", "Institution accountant", "Group CFO", "Group CEO", "Board of trustees"] as const;
export async function approvalMatrix(group: Group) {
  const saved = check(await supabaseAdmin.from("edu_approval_matrix").select("row_key, first_approver, final_approver, saved_at").eq("group_id", group.id)) as { row_key: string; first_approver: string; final_approver: string; saved_at: string }[];
  return {
    approvers: [...APPROVERS], saved_at: saved.map((s) => s.saved_at).sort().pop() ?? null,
    rows: MATRIX_ROWS.map(([key, label, first, final]) => { const s = saved.find((x) => x.row_key === key); return { key, label, first: s?.first_approver ?? first, final: s?.final_approver ?? final }; }),
  };
}
export async function saveMatrix(group: Group, input: unknown, actor: Actor) {
  const row = z.object({ key: z.enum(MATRIX_ROWS.map((r) => r[0]) as [string, ...string[]]), first: z.enum(APPROVERS), final: z.enum(APPROVERS) }).strict();
  const { rows: list } = z.object({ rows: z.array(row).length(MATRIX_ROWS.length) }).strict().parse(input);
  if (new Set(list.map((r) => r.key)).size !== MATRIX_ROWS.length) throw new HttpError(400, "Give each row once.");
  check(await supabaseAdmin.from("edu_approval_matrix").upsert(list.map((r) => ({ group_id: group.id, row_key: r.key, first_approver: r.first, final_approver: r.final, saved_by: actor.profile, saved_at: new Date().toISOString() })), { onConflict: "group_id,row_key" }).select("row_key"));
  await log(actor, group, group.members, "MANAGEMENT approval matrix saved", { rows: list });
  const summary = list.map((r) => `${MATRIX_ROWS.find((m) => m[0] === r.key)![1]}: ${r.first} then ${r.final}`).join("; ");
  await announce(actor, group, group.members, `Group approval matrix updated. ${summary}`);
  return { ok: true, told: group.members.filter((m) => m.writable).map((m) => m.label) };
}

// ═════════════ operating model: institution targets ═════════════
interface Target { institution_name: string; students: number | null; fees_pct: number | null; result_pct: number | null; surplus_pct: number | null }
export async function targets(group: Group) {
  const [R, found] = await Promise.all([gather(group.members), supabaseAdmin.from("edu_targets").select("institution_name, students, fees_pct, result_pct, surplus_pct").eq("group_id", group.id)]);
  const T = check(found) as Target[];
  return {
    year: R[0]?.f.year ?? "",
    items: institutionsOf(R).map((i) => {
      const t = T.find((x) => x.institution_name === i.name);
      const cells = ([["students", i.students], ["fees_pct", i.fees], ["result_pct", i.result?.pct ?? null], ["surplus_pct", i.surplus_pct]] as const)
        .map(([key, actual]) => { const target = t?.[key] ?? null; return { key, actual, target, met: target === null || actual === null ? null : actual >= target }; });
      const set = cells.filter((c) => c.met !== null);
      return { name: i.name, code: i.code, cells, met: set.filter((c) => c.met).length, of: set.length };
    }),
  };
}
export async function saveTarget(group: Group, input: unknown, actor: Actor) {
  const i = z.object({ institution_name: text(2, 160, "Choose the institution."), students: z.number().int().min(0).max(1_000_000).nullable(), fees_pct: percent.nullable(), result_pct: percent.nullable(), surplus_pct: z.number().int().min(-100).max(100).nullable() }).strict().parse(input);
  institution(group, i.institution_name);
  check(await supabaseAdmin.from("edu_targets").upsert({ group_id: group.id, ...i }, { onConflict: "group_id,institution_name" }).select("institution_name"));
  await log(actor, group, schoolsOf(group, i.institution_name), "MANAGEMENT institution targets saved", i);
  return { ok: true };
}
export async function saveBranchTargets(group: Group, input: unknown, actor: Actor) {
  const i = z.object({ target_fee_pct: percent.nullable(), target_attendance_pct: percent.nullable(), target_average_pct: percent.nullable() }).strict().parse(input);
  check(await supabaseAdmin.from("edu_groups").update({ ...i, targets_set_on: today() }).eq("id", group.id).select("id"));
  await log(actor, group, [], "MANAGEMENT branch targets saved", i);
  return { ok: true };
}
