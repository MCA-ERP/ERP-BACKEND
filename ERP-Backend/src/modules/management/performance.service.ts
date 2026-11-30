import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { leadership } from "../accounts/accounts.service";
import { holistic } from "../school/results.service";
import { roster } from "../school/student-mgmt.service";
import { everyone } from "../school/fees2.service";
import { meritList, offers, releaseExpired, seatMatrix } from "../school/admission-extra.service";
import { confirmAdmission, admissionYear } from "../admissions/admissions.service";
import { remind } from "../admissions/admissions-selection.service";
import { member, pick, type Group, type Member } from "./access";
import { audit, tell, type Actor } from "./govern.service";
import { facts, gather, one, pct, rows, sum, today } from "./facts";

/**
 * The Academics, Finance and Admissions pages. Figures come from the same functions the school portals use; the few
 * changes go through those functions too, for a school in the signed-in person's group, and are written to the audit log.
 */
const uid = z.string().uuid("Invalid id.");
const withModule = (list: Member[], ...codes: string[]) => list.filter((m) => codes.some((c) => m.modules.includes(c)));
const mergeBy = <T>(lists: T[][], key: (t: T) => string, add: (a: T, b: T) => T): T[] => {
  const out = new Map<string, T>();
  for (const t of lists.flat()) { const have = out.get(key(t)); out.set(key(t), have ? add(have, t) : { ...t }); }
  return [...out.values()];
};

// ═════════════ holistic progress cards ═════════════
const STAGES = ["Nursery", "Classes 1", "Classes 3", "Classes 6", "Classes 9"];
export async function progressCards(group: Group, school?: unknown) {
  const list = withModule(pick(group, school), "exams");
  const each = await Promise.all(list.map(async (m) => {
    const f = await facts(m);
    const [h, ro, found] = await Promise.all([
      holistic(m.id), roster(m.id),
      rows<{ student_id: string; term: string; parent_note: string; student_reflection: string }>((a, b) => supabaseAdmin.from("holistic_cards").select("student_id, term, parent_note, student_reflection").eq("institution_id", m.id).gte("updated_at", f.year_start).order("student_id").order("term").range(a, b)),
    ]);
    const term = found.some((c) => c.term === "Term 2") ? "Term 2" : "Term 1";
    const cards = found.filter((c) => c.term === term);
    return { h, term, year: f.year, students: ro.items.filter((x) => x.status === "Enrolled").length, cards: cards.length, parents: cards.filter((c) => c.parent_note).length, reflections: cards.filter((c) => c.student_reflection).length };
  }));
  const stages = mergeBy(each.map((e) => e.h.stages), (s) => s.name, (a, b) => ({ ...a, total: a.total + b.total, complete: a.complete + b.complete }))
    .map((s) => ({ ...s, pct: pct(s.complete, s.total) ?? 0 })).sort((a, b) => STAGES.findIndex((o) => a.name.startsWith(o)) - STAGES.findIndex((o) => b.name.startsWith(o)));
  const complete = sum(stages, (s) => s.complete), total = sum(stages, (s) => s.total);
  return { term: each.some((e) => e.term === "Term 2") ? "Term 2" : "Term 1", year: each[0]?.year ?? "", complete, total, parents: sum(each, (e) => e.parents), reflections: sum(each, (e) => e.reflections), cards: sum(each, (e) => e.cards), stages };
}

// ═════════════ finance: today's money, and the year's ═════════════
export async function liveFinance(group: Group) {
  const list = withModule(group.members, "fees");
  const L = await Promise.all(list.map(async (m) => ({ m, d: await leadership(m.id) })));
  const total = (f: (d: (typeof L)[number]["d"]) => number) => sum(L, (x) => f(x.d));
  const budget = total((d) => sum(d.revenue_table, (r) => r.budget));
  const budgeted = total((d) => sum(d.revenue_table.filter((r) => r.budget !== null), (r) => r.actual));
  const concessions = total((d) => d.tiles.concessions.amount);
  const billed = sum(await gather(list), (r) => r.f.fees?.annual);
  const totals = (key: "by_hour" | "buckets" | "concessions") => mergeBy(L.map((x) => x.d[key] as { label: string; total: number }[]), (t) => t.label, (a, b) => ({ ...a, total: a.total + b.total }));
  return {
    has_fees: list.length > 0, today: today(), stamp: new Date().toISOString(),
    tiles: {
      today: { amount: total((d) => d.tiles.today.amount), receipts: total((d) => d.tiles.today.receipts) },
      month: { amount: total((d) => d.tiles.month.amount), receipts: total((d) => d.tiles.month.receipts) },
      outstanding: { amount: total((d) => d.tiles.outstanding.amount), overdue_students: total((d) => d.tiles.outstanding.overdue_students) },
      revenue: { amount: total((d) => d.tiles.revenue.amount), pct_of_budget: budget ? Math.round((budgeted / budget) * 100) : null },
      concessions: { amount: concessions, pct_of_billed: pct(concessions, billed) },
    },
    by_hour: totals("by_hour"), buckets: totals("buckets"), concessions: totals("concessions").sort((a, b) => b.total - a.total),
    recent: L.flatMap((x) => x.d.recent.map((r) => ({ ...r, school: x.m.short }))).sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, 8),
    revenue_table: mergeBy(L.map((x) => x.d.revenue_table), (r) => r.head, (a, b) => ({ head: a.head, budget: a.budget === null && b.budget === null ? null : (a.budget ?? 0) + (b.budget ?? 0), actual: a.actual + b.actual, variance: null }))
      .map((r) => ({ ...r, variance: r.budget === null ? null : r.actual - r.budget })),
  };
}
const monthName = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString("en-IN", { month: "short", timeZone: "UTC" });
export async function feeCollection(group: Group, school?: unknown) {
  const list = withModule(pick(group, school), "fees");
  const R = await gather(list);
  const now = today();
  const paidToday = await Promise.all(list.map(async (m) => rows<{ total: number }>((a, b) => supabaseAdmin.from("fee_payments").select("total").eq("institution_id", m.id).eq("status", "Paid").eq("paid_on", now).order("id").range(a, b))));
  const months = mergeBy(R.map((r) => r.f.fees?.months ?? []), (x) => x.month, (a, b) => ({ ...a, total: a.total + b.total })).sort((a, b) => (a.month < b.month ? -1 : 1));
  const collected = sum(R, (r) => r.f.fees?.collected), owe = sum(R, (r) => r.f.fees?.owe_now);
  return {
    has_fees: list.length > 0, year: R[0]?.f.year ?? "", as_of: new Date().toISOString(),
    billed: sum(R, (r) => r.f.fees?.annual), collected, collected_pct: pct(collected, collected + owe),
    outstanding: sum(R, (r) => r.f.fees?.pending), overdue_students: sum(R, (r) => r.f.fees?.overdue_students),
    this_month: months.find((m) => m.month === now.slice(0, 7))?.total ?? 0, today: sum(paidToday.flat(), (p) => p.total),
    months: months.map((m) => ({ label: monthName(m.month), total: m.total })),
  };
}
export async function outstanding(group: Group) {
  const list = withModule(group.members, "fees");
  const each = await Promise.all(list.map(async (m) => {
    const [f, all, sent, waiting] = await Promise.all([
      facts(m), everyone(m.id),
      supabaseAdmin.from("fee_reminders").select("student_id, sent_on").eq("institution_id", m.id).order("sent_on", { ascending: false }).limit(5000),
      supabaseAdmin.from("fee_concessions").select("id", { count: "exact", head: true }).eq("institution_id", m.id).in("status", ["Pending", "Under review"]),
    ]);
    check({ data: null, error: waiting.error });
    const reminders = check(sent) as { student_id: string; sent_on: string }[];
    const worst = [...all.agg.by_class].sort((a, b) => b[1] - a[1])[0];
    return { school: m.label, outstanding: f.fees?.pending ?? 0, students: f.fees?.overdue_students ?? 0, note: worst && worst[1] > 0 ? `${worst[0]} has the most pending` : "", last: reminders[0]?.sent_on ?? "", reminded: new Set(reminders.filter((r) => r.sent_on === reminders[0]?.sent_on).map((r) => r.student_id)).size, waiting: waiting.count ?? 0 };
  }));
  const last = each.map((e) => e.last).sort().pop() ?? "";
  return { items: each, reminder: last ? { on: last, students: sum(each.filter((e) => e.last === last), (e) => e.reminded) } : null, concessions_waiting: sum(each, (e) => e.waiting) };
}
export async function incomeAndSpending(group: Group, school?: unknown) {
  const R = await gather(withModule(pick(group, school), "fees"));
  const books = R.map((r) => r.f.books).filter((b) => b !== null);
  const heads = (key: "income_lines" | "expense_lines") => mergeBy(books.map((b) => b![key]), (l) => l.name, (a, b) => ({ name: a.name, amount: a.amount + b.amount })).sort((a, b) => b.amount - a.amount);
  const income = sum(books, (b) => b!.income), spending = sum(books, (b) => b!.spending);
  const expenses = heads("expense_lines");
  const salaries = sum(expenses.filter((e) => /salar|wage/i.test(e.name)), (e) => e.amount);
  return { has_books: books.length > 0, year: R[0]?.f.year ?? "", as_of: new Date().toISOString(), income, concessions: sum(books, (b) => b!.concessions), spending, surplus: income - spending, surplus_pct: pct(income - spending, income), salaries_pct: pct(salaries, spending), income_lines: heads("income_lines"), expense_lines: expenses };
}

// ═════════════ admissions ═════════════
const ADMISSIONS = ["admissions", "online_admissions"];
export async function funnel(group: Group) {
  const list = withModule(group.members, ...ADMISSIONS);
  const [R, seats, year] = await Promise.all([
    gather(list),
    Promise.all(list.map(async (m) => check(await supabaseAdmin.from("adm_class_rules").select("class_name, seats, sort_order").eq("institution_id", m.id).order("sort_order")) as { class_name: string; seats: number }[])),
    list[0] ? admissionYear(list[0].id) : Promise.resolve(""),
  ]);
  return {
    year, schools: R.map((r) => r.m.label),
    steps: (["enquiries", "applications", "admitted"] as const).map((k) => ({ step: k[0].toUpperCase() + k.slice(1), by: R.map((r) => r.f.admissions?.[k] ?? 0), whole: sum(R, (r) => r.f.admissions?.[k]) })),
    conversion: R.map((r) => ({ label: r.m.label, pct: pct(r.f.admissions?.admitted ?? 0, r.f.admissions?.enquiries ?? 0) })),
    seats: mergeBy(seats, (s) => s.class_name, (a, b) => ({ ...a, seats: a.seats + b.seats })).filter((s) => s.seats > 0).map((s) => ({ class_name: s.class_name, seats: s.seats })),
  };
}
export async function strengthByClass(group: Group) {
  const R = await gather(group.members);
  const names = [...new Set(R.flatMap((r) => r.f.classes.map((c) => c.name)))];
  return { schools: R.map((r) => r.m.label), rows: names.map((name) => { const by = R.map((r) => r.f.classes.find((c) => c.name === name)?.students ?? null); return { class_name: name, by, total: sum(by, (n) => n) }; }), total: sum(R, (r) => r.f.students) };
}
/** Schools whose admission programmes are set up. Reading the matrix of one that never did would write a starting list into it. */
async function withProgrammes(group: Group) {
  const list = withModule(group.members, ...ADMISSIONS);
  const has = await Promise.all(list.map(async (m) => (check(await supabaseAdmin.from("adm_programmes").select("name").eq("institution_id", m.id).limit(1)) as unknown[]).length > 0));
  return list.filter((_, i) => has[i]);
}
export async function seats(group: Group) {
  const list = await withProgrammes(group);
  const all = (await Promise.all(list.map((m) => seatMatrix(m.id)))).flat();
  const categories = [...new Set(all.flatMap((p) => Object.keys(p.categories)))];
  const merged = mergeBy(all.map((p) => [p]), (p) => p.name, (a, b) => {
    const cats = { ...a.categories } as Record<string, { seats: number; confirmed: number }>;
    for (const [k, v] of Object.entries(b.categories as Record<string, { seats: number; confirmed: number }>)) cats[k] = { seats: (cats[k]?.seats ?? 0) + v.seats, confirmed: (cats[k]?.confirmed ?? 0) + v.confirmed };
    return { name: a.name, total: a.total + b.total, categories: cats, open: a.open + b.open };
  });
  const year = list[0] ? await admissionYear(list[0].id) : "";
  return {
    year, categories,
    tiles: categories.map((c) => { const confirmed = sum(merged, (p) => (p.categories as Record<string, { confirmed: number }>)[c]?.confirmed), n = sum(merged, (p) => (p.categories as Record<string, { seats: number }>)[c]?.seats); return { category: c, confirmed, seats: n, open: n - confirmed }; }),
    rows: merged,
  };
}
interface Offer { id: string; application_id: string; category: string; offered_on: string; accept_by: string; status: string; app: { code: string; child: string; class_sought: string } | { code: string; child: string; class_sought: string }[] | null }
/** An offer past its date that the family never accepted counts as expired, whether or not the seat was released. */
export const offerStatus = (status: string, acceptBy: string, now = today()) => (status === "Offered" && acceptBy < now ? "Expired" : status);
export async function tracking(group: Group) {
  const list = withModule(group.members, ...ADMISSIONS);
  const each = await Promise.all(list.map(async (m) => ((await offers(m.id)) as Offer[]).map((o) => {
    const a = one(o.app);
    return { id: o.id, school_id: m.id, school: m.label, application_id: o.application_id, code: a?.code ?? "", child: a?.child ?? "", class_name: a?.class_sought ?? "", category: o.category, offered_on: o.offered_on, accept_by: o.accept_by, status: offerStatus(o.status, o.accept_by), releasable: o.status === "Offered" && o.accept_by < today(), writable: m.writable };
  })));
  const items = each.flat().sort((a, b) => (a.offered_on < b.offered_on ? 1 : -1));
  const year = list[0] ? await admissionYear(list[0].id) : "";
  return { year, items, counts: ["Offered", "Accepted", "Fee paid", "Confirmed", "Expired"].map((status) => ({ status, count: items.filter((o) => o.status === status).length })), releasable: items.filter((o) => o.releasable && o.writable).length };
}
export async function merit(group: Group, school?: unknown, programme?: unknown) {
  // a school named by the browser is checked before anything else
  const asked = school ? member(group, school) : null;
  const list = await withProgrammes(group);
  if (!list.length) return { schools: [], school_id: "", programmes: [], programme: null, rows: [], cutoff: null };
  const m = asked ?? list[0];
  if (!list.some((x) => x.id === m.id)) throw new HttpError(404, "That school has not set up its admission programmes.");
  const d = await meritList(m.id, typeof programme === "string" && programme ? programme : undefined);
  return {
    schools: list.map((x) => ({ id: x.id, label: x.label })), school_id: m.id, programmes: d.programmes,
    programme: { name: d.programme.name, test_weight: d.programme.test_weight, interview_weight: d.programme.interview_weight, seats_on_merit: d.programme.seats_on_merit, tie_break: d.programme.tie_break },
    rows: d.rows.map((r) => ({ id: r.id, rank: r.rank, code: r.code, child: r.child, category: r.category, test: r.test, interview: r.interview, score: r.score, state: r.state })), cutoff: d.cutoff,
  };
}

// ── the changes ──
async function offerOf(group: Group, id: string) {
  const o = check(await supabaseAdmin.from("adm_offers").select("id, institution_id, application_id, status, accept_by, app:application_id(code, child)").eq("id", uid.parse(id)).in("institution_id", withModule(group.members, ...ADMISSIONS).map((m) => m.id)).maybeSingle()) as unknown as
    { id: string; institution_id: string; application_id: string; status: string; accept_by: string; app: { code: string; child: string } | { code: string; child: string }[] | null } | null;
  if (!o) throw new HttpError(404, "Offer not found.");
  const school = member(group, o.institution_id);
  if (!school.writable) throw new HttpError(403, "This school's subscription has expired, so nothing can be changed.");
  return { o, school, code: one(o.app)?.code ?? "" };
}
export async function offerAction(group: Group, id: string, input: unknown, actor: Actor) {
  const { action } = z.object({ action: z.enum(["confirm", "fee_link", "remind"]) }).strict().parse(input);
  const { o, school, code } = await offerOf(group, id);
  if (action === "confirm") {
    if (o.status !== "Fee paid") throw new HttpError(409, "An admission is confirmed once the fee is paid.");
    await confirmAdmission(school.id, actor.profile, o.application_id);
  } else {
    if (action === "fee_link" ? o.status !== "Accepted" : o.status !== "Offered") throw new HttpError(409, "That offer has moved on. Reload the page.");
    if (action === "remind") await remind(school.id, o.application_id);
    await tell(actor, school, group, action === "remind" ? `Admissions: follow up the seat offer ${code}, accept by ${o.accept_by}` : `Admissions: send the fee link for the accepted offer ${code}`);
  }
  await audit(actor, school, group, `MANAGEMENT admission ${action.replace("_", " ")}`, { application: code });
  return { ok: true, school: school.label };
}
export async function release(group: Group, input: unknown, actor: Actor) {
  const { school } = z.object({ school: uid.optional() }).strict().parse(input ?? {});
  const list = withModule(school ? [member(group, school)] : group.members, ...ADMISSIONS).filter((m) => m.writable);
  let expired = 0, offered = 0;
  for (const m of list) {
    const late = await supabaseAdmin.from("adm_offers").select("id", { count: "exact", head: true }).eq("institution_id", m.id).eq("status", "Offered").lt("accept_by", today());
    check({ data: null, error: late.error });
    if (!late.count) continue;
    const r = await releaseExpired(m.id);
    expired += r.expired; offered += r.offered;
    await audit(actor, m, group, "MANAGEMENT expired seats released", r);
  }
  return { expired, offered };
}
export async function publishMerit(group: Group, input: unknown, actor: Actor) {
  const i = z.object({ school: uid, programme: z.string().trim().min(1).max(80) }).strict().parse(input);
  const school = member(group, i.school);
  if (!school.writable) throw new HttpError(403, "This school's subscription has expired, so nothing can be changed.");
  if (!(await withProgrammes(group)).some((m) => m.id === school.id)) throw new HttpError(404, "That school has not set up its admission programmes.");
  await tell(actor, school, group, `Admissions: publish the merit list for ${i.programme} to families`);
  await audit(actor, school, group, "MANAGEMENT merit list publication requested", { programme: i.programme });
  return { ok: true, school: school.label };
}
