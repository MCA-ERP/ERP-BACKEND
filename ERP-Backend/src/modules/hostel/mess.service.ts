import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import * as ho from "../school/hostel.service";
import { raiseTicket } from "../teacher/teacher.service";
import { addDays, hostelRules, need133, nice, today, weekday } from "./hostel-rules";
import { ensureMessBills } from "./mess-billing";
import { dietText, foodAlerts, world, type World } from "./rooms.service";
import { openOutings } from "./leave.service";

/** The mess: the weekly menu, today's meal count and special diets, meal plans and the residents' ratings. */
export type Diet = "Veg" | "Non-veg" | "Jain" | "No plan";
export const dietOf = (plan: string): Diet => (/jain/i.test(plan) ? "Jain" : /non[\s-]*veg/i.test(plan) ? "Non-veg" : /veg/i.test(plan) ? "Veg" : "No plan");
export const MEALS = ["Breakfast", "Lunch", "Snacks", "Dinner"] as const;
export type Meal = (typeof MEALS)[number];
const FIELD = { Breakfast: "breakfast", Lunch: "lunch", Snacks: "snacks", Dinner: "dinner" } as const;

export async function weeklyMenu(inst: string) {
  const [m, r] = await Promise.all([ho.menu(inst), hostelRules(inst)]);
  return { week: m.week, today: m.today, times: { Breakfast: r.breakfast_time, Lunch: r.lunch_time, Snacks: r.snacks_time, Dinner: r.dinner_time }, rows: m.rows };
}

/** Today's meals: who is eating (everyone not away), by plan, and who needs care with food. */
export async function mealCount(inst: string, mods: string[], w?: World) {
  const x = w ?? (await world(inst));
  const on = today();
  const [menu, plans, open, notes, day] = await Promise.all([
    weeklyMenu(inst), ho.mealPlans(inst), openOutings(inst),
    supabaseAdmin.from("hostel_allocations").select("student_id, diet_note").eq("institution_id", inst).neq("status", "Vacated").limit(10000),
    supabaseAdmin.from("mess_day_students").select("student_id", { count: "exact", head: true }).eq("institution_id", inst).eq("opted", true),
  ]);
  const away = new Set([...open.filter((o) => o.status === "Out").map((o) => o.student_id), ...x.s.allocs.filter((a) => a.status === "On home leave").map((a) => a.student_id)]);
  const eating = x.s.allocs.filter((a) => !away.has(a.student_id));
  const P = new Map(plans.items.map((p) => [p.id, p.name]));
  const planOf = (id: string | null) => (id ? P.get(id) ?? "" : "");
  const diets = { Veg: 0, "Non-veg": 0, Jain: 0, "No plan": 0 } as Record<Diet, number>;
  for (const a of eating) diets[dietOf(planOf(a.meal_plan_id))]++;
  const food = await foodAlerts(inst, x.s.allocs.map((a) => a.student_id), mods);
  const N = new Map((check(notes) as { student_id: string; diet_note: string }[]).map((n) => [n.student_id, n.diet_note]));
  const special = x.s.allocs.flatMap((a) => {
    const h = food.get(a.student_id); const text = dietText(h?.allergy, N.get(a.student_id));
    const k = x.kids.get(a.student_id); const at = x.place(a.bed_id);
    return text ? [{ student_id: a.student_id, student: k?.name ?? "", class_label: k?.class_label ?? "", registration_no: k?.registration_no ?? "", diet: text, what_to_do: h?.what_to_do ?? "", severe: !!h?.severe, plan: planOf(a.meal_plan_id), hostel: at.hostel, bed: at.bed }] : [];
  }).sort((a, b) => a.hostel.localeCompare(b.hostel) || a.bed.localeCompare(b.bed));
  const row = menu.rows[menu.today];
  return {
    date: on, day: weekday(on), residents: x.s.allocs.length, away: away.size, eating: eating.length, diets, day_scholars: day.count ?? 0, special,
    meals: MEALS.map((meal) => ({ meal, time: menu.times[meal], menu: row?.[FIELD[meal]] ?? "" })),
  };
}

// ═════════════ meal plans ═════════════
/** The first day of next month and of the one after: when a new plan can start. */
export function planStarts(on: string) {
  const first = (n: number) => { const d = new Date(`${on.slice(0, 7)}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 10); };
  return [first(1), first(2)];
}
export async function plans(inst: string) {
  await need133();
  // opening the plans also sends this month's charges, when the school bills the mess monthly
  await ensureMessBills(inst);
  const [p, w, r, rules] = await Promise.all([ho.mealPlans(inst), world(inst), supabaseAdmin.from("hostel_allocations").select("id, next_meal_plan_id, next_plan_from").eq("institution_id", inst).neq("status", "Vacated").limit(10000), hostelRules(inst)]);
  const N = new Map(p.items.map((x) => [x.id, x.name]));
  const next = new Map((check(r) as { id: string; next_meal_plan_id: string | null; next_plan_from: string | null }[]).map((x) => [x.id, x]));
  return {
    billing: rules.mess_billing, starts: planStarts(today()),
    items: p.items.map((x) => ({ id: x.id, name: x.name, meals: x.meals, per_month: x.per_month, status: x.status, residents: x.students, monthly: x.per_month === null ? null : x.per_month * x.students })),
    residents: w.s.allocs.map((a) => { const k = w.kids.get(a.student_id); const n = next.get(a.id); return { id: a.id, name: k?.name ?? "", bed: w.place(a.bed_id).bed, plan_id: a.meal_plan_id, plan: a.meal_plan_id ? N.get(a.meal_plan_id) ?? "" : "", next: n?.next_meal_plan_id ? `${N.get(n.next_meal_plan_id) ?? ""} from ${nice(n.next_plan_from!)}` : "" }; }).sort((a, b) => a.bed.localeCompare(b.bed)),
  };
}
/** A change of plan starts from the first of a coming month; the charge follows it. */
export async function changePlan(inst: string, input: unknown) {
  const i = z.object({ allocation_id: z.string().uuid("Choose the resident."), meal_plan_id: z.string().uuid("Choose the plan."), from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).strict().parse(input);
  await need133();
  if (!planStarts(today()).includes(i.from)) throw new HttpError(400, "A new plan starts on the first of next month or the month after.");
  const [plan, al] = await Promise.all([
    supabaseAdmin.from("hostel_meal_plans").select("id, name, status").eq("id", i.meal_plan_id).eq("institution_id", inst).maybeSingle(),
    supabaseAdmin.from("hostel_allocations").select("student_id, meal_plan_id").eq("id", i.allocation_id).eq("institution_id", inst).neq("status", "Vacated").maybeSingle(),
  ]);
  const p = check(plan) as { name: string; status: string } | null; const a = check(al) as { student_id: string; meal_plan_id: string | null } | null;
  if (!p || p.status !== "Active") throw new HttpError(404, "Meal plan not found.");
  if (!a) throw new HttpError(404, "Resident not found.");
  const same = a.meal_plan_id === i.meal_plan_id;
  check(await supabaseAdmin.from("hostel_allocations").update({ next_meal_plan_id: same ? null : i.meal_plan_id, next_plan_from: same ? null : i.from }).eq("id", i.allocation_id).eq("institution_id", inst).select("id"));
  return { plan: p.name, from: i.from, cancelled: same };
}

// ═════════════ residents' ratings, sent from the parent app ═════════════
interface Rating { id: string; student_id: string; meal: Meal; rating: number; comment: string; meal_date: string; raised_code: string }
export const average = (list: { rating: number }[]) => (list.length ? Math.round((list.reduce((n, x) => n + x.rating, 0) / list.length) * 10) / 10 : null);
export async function feedback(inst: string) {
  await need133();
  const rows = (check(await supabaseAdmin.from("mess_feedback").select("id, student_id, meal, rating, comment, meal_date, raised_code").eq("institution_id", inst).gte("meal_date", addDays(today(), -6)).order("meal_date", { ascending: false }).order("created_at", { ascending: false }).limit(5000)) ?? []) as Rating[];
  return {
    ratings: MEALS.map((meal) => { const mine = rows.filter((r) => r.meal === meal); return { meal, average: average(mine), count: mine.length }; }),
    comments: rows.filter((r) => r.comment.trim()).slice(0, 200).map((r) => ({ id: r.id, meal: r.meal, rating: r.rating, comment: r.comment, date: r.meal_date, raised: r.raised_code })),
  };
}
/** Sends one comment to the mess manager as a request. The student is not named. */
export async function raiseWithMess(inst: string, me: string, id: string) {
  const r = check(await supabaseAdmin.from("mess_feedback").select("meal, rating, comment, meal_date, raised_code").eq("id", z.string().uuid().parse(id)).eq("institution_id", inst).maybeSingle()) as Omit<Rating, "id" | "student_id"> | null;
  if (!r) throw new HttpError(404, "Comment not found.");
  if (r.raised_code) throw new HttpError(409, `Already raised as ${r.raised_code}.`);
  const t = await raiseTicket(inst, me, { category: "Other staff requests", subject: `Mess feedback · ${r.meal}`, details: `${r.meal} on ${nice(r.meal_date)} · rated ${r.rating} of 5\n\n${r.comment}` }, "Staff");
  check(await supabaseAdmin.from("hd_tickets").update({ assigned_name: "Mess manager" }).eq("id", t.id).eq("institution_id", inst).select("id"));
  check(await supabaseAdmin.from("mess_feedback").update({ raised_code: t.code }).eq("id", id).eq("institution_id", inst).select("id"));
  return { code: t.code };
}

// ═════════════ canteen: every top-up and purchase ═════════════
export async function walletLedger(inst: string) {
  const since = addDays(today(), -29);
  const [sales, desk, online] = await Promise.all([
    supabaseAdmin.from("canteen_sales").select("student_id, items, amount, sold_at").eq("institution_id", inst).gte("sold_at", `${since}T00:00:00+05:30`).order("sold_at", { ascending: false }).limit(3000),
    supabaseAdmin.from("canteen_txns").select("student_id, kind, amount, txn_on").eq("institution_id", inst).gte("txn_on", since).order("txn_on", { ascending: false }).limit(3000),
    supabaseAdmin.from("parent_topups").select("student_id, amount, paid_at, created_by").eq("institution_id", inst).eq("status", "Paid").gte("paid_at", `${since}T00:00:00+05:30`).order("paid_at", { ascending: false }).limit(2000),
  ]);
  type Online = { student_id: string; amount: number; paid_at: string; created_by: string | null };
  const paid = (online.error && /does not exist|schema cache/i.test(online.error.message) ? [] : check(online) ?? []) as Online[];
  const people = [...new Set(paid.flatMap((p) => (p.created_by ? [p.created_by] : [])))];
  const [names, w] = await Promise.all([
    people.length ? supabaseAdmin.from("user_profiles").select("id, first_name, last_name").eq("institution_id", inst).in("id", people.slice(0, 500)) : Promise.resolve({ data: [], error: null }),
    world(inst),
  ]);
  const N = new Map(((check(names) ?? []) as { id: string; first_name: string; last_name: string }[]).map((p) => [p.id, `${p.first_name} ${p.last_name}`.trim()]));
  const who = (id: string) => w.kids.get(id)?.name ?? "";
  const at = (iso: string) => `${new Date(iso).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" })} ${new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" })}`;
  const items = [
    ...(check(sales) as { student_id: string; items: string; amount: number; sold_at: string }[]).map((s) => ({ when: at(s.sold_at), type: "Purchase", student: who(s.student_id), details: s.items, amount: -s.amount })),
    ...(check(desk) as { student_id: string; kind: string; amount: number; txn_on: string }[]).map((t) => ({ when: t.txn_on, type: t.kind, student: who(t.student_id), details: "Fee desk", amount: t.kind === "Top-up" ? t.amount : -t.amount })),
    ...paid.map((p) => ({ when: at(p.paid_at), type: "Top-up", student: who(p.student_id), details: ["Online", p.created_by ? N.get(p.created_by) : ""].filter(Boolean).join(" · "), amount: p.amount })),
  ].sort((a, b) => b.when.localeCompare(a.when));
  return { since, items };
}
