import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import type { Group } from "./access";

interface Overview { id: string; plan_code: string | null; plan_name: string | null; price_per_student_paise: number | null; renews_on: string | null; trial_ends_on: string | null; students: number | null }
const SEES_PRICE = ["chairman", "ceo", "cfo", "trustee"];

/** The plan each of the group's schools is on. Read only: plans are changed by the platform team. */
export async function plans(group: Group) {
  const ids = group.members.map((m) => m.id);
  const [subs, limits] = await Promise.all([
    supabaseAdmin.from("platform_school_overview").select("id, plan_code, plan_name, price_per_student_paise, renews_on, trial_ends_on, students").in("id", ids),
    supabaseAdmin.from("plans").select("code, student_limit"),
  ]);
  const byId = new Map(((check(subs) ?? []) as Overview[]).map((s) => [s.id, s]));
  const limit = new Map(((check(limits) ?? []) as { code: string; student_limit: number | null }[]).map((p) => [p.code, p.student_limit]));
  const price = SEES_PRICE.includes(group.role);
  return {
    price,
    items: group.members.map((m) => {
      const s = byId.get(m.id);
      return {
        id: m.id, school: m.branch ? `${m.name} · ${m.branch}` : m.name, plan: s?.plan_name ?? "", status: m.status,
        students: s?.students ?? 0, student_limit: s?.plan_code ? limit.get(s.plan_code) ?? null : null,
        price_per_student_paise: price ? s?.price_per_student_paise ?? null : null,
        trial_ends_on: m.status === "Trial" ? s?.trial_ends_on ?? null : null, renews_on: m.status === "Trial" ? null : s?.renews_on ?? null,
      };
    }),
  };
}
