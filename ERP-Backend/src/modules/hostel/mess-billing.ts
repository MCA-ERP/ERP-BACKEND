import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { hostelRules, ready133, today } from "./hostel-rules";

/** Meal plan changes that start next month, and each month's mess charge for Fee & Finance. */

/** A plan chosen for a later month becomes the resident's plan on its day. */
export async function applyDuePlans(inst: string, on = today()) {
  if (!(await ready133())) return;
  const due = (check(await supabaseAdmin.from("hostel_allocations").select("id, next_meal_plan_id").eq("institution_id", inst).neq("status", "Vacated").not("next_plan_from", "is", null).lte("next_plan_from", on).limit(2000)) ?? []) as { id: string; next_meal_plan_id: string | null }[];
  // one update per new plan, however many beds move to it
  const byPlan = new Map<string | null, string[]>();
  for (const a of due) byPlan.set(a.next_meal_plan_id, [...(byPlan.get(a.next_meal_plan_id) ?? []), a.id]);
  await Promise.all([...byPlan].map(async ([plan, ids]) => check(await supabaseAdmin.from("hostel_allocations").update({ meal_plan_id: plan, next_meal_plan_id: null, next_plan_from: null }).in("id", ids).eq("institution_id", inst).select("id"))));
}

/**
 * Raises this month's mess charge for residents on a priced meal plan, when the School Admin has turned monthly mess
 * billing on. One charge a student a month, whoever asks and however often. With `studentId`, only that student's.
 * A failure never stops the fees screen that asked.
 */
export async function ensureMessBills(inst: string, studentId?: string) {
  try {
    if (!(await ready133()) || !(await hostelRules(inst)).mess_billing) return 0;
    const on = today();
    await applyDuePlans(inst, on);
    let q = supabaseAdmin.from("hostel_allocations").select("student_id, meal_plan_id").eq("institution_id", inst).neq("status", "Vacated").not("meal_plan_id", "is", null).lte("from_date", on);
    if (studentId) q = q.eq("student_id", studentId);
    const residents = (check(await q.limit(10000)) ?? []) as { student_id: string; meal_plan_id: string }[];
    if (!residents.length) return 0;
    const plans = new Map(((check(await supabaseAdmin.from("hostel_meal_plans").select("id, name, per_month").eq("institution_id", inst)) ?? []) as { id: string; name: string; per_month: number | null }[]).map((p) => [p.id, p]));
    const month = on.slice(0, 7);
    const rows = residents.flatMap((r) => { const p = plans.get(r.meal_plan_id); return p?.per_month ? [{ institution_id: inst, student_id: r.student_id, month, plan_name: p.name.slice(0, 60), amount: p.per_month }] : []; });
    if (!rows.length) return 0;
    return ((check(await supabaseAdmin.from("hostel_mess_bills").upsert(rows, { onConflict: "student_id,month", ignoreDuplicates: true }).select("student_id")) ?? []) as unknown[]).length;
  } catch (err) {
    console.error("Mess charges not raised:", err instanceof Error ? err.message : err);
    return 0;
  }
}
