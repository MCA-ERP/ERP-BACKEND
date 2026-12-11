import { randomUUID } from "node:crypto";
import { supabaseAdmin } from "../../../db/client";
import { setPlanModules } from "./modules.service";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { clearEntitlementCache } from "../../lib/entitlements";
import { createUser } from "./admin.service";
import { getSetting } from "./settings.service";
import { emitEvent } from "../integrations/events";
import { notifySchoolSafely } from "../messaging/messaging.service";
import { parsePage, safeSearch } from "../../lib/query";

export const SCHOOL_STATUSES = ["Pending", "Trial", "Active", "Overdue", "Suspended", "Expired", "Inactive"] as const;
export type SchoolStatus = (typeof SCHOOL_STATUSES)[number];

/** Status groups used by the Schools tabs and the dashboard. */
const GROUPS: Record<string, SchoolStatus[]> = {
  pending: ["Pending"],
  active: ["Active", "Trial"],
  inactive: ["Overdue", "Suspended", "Expired", "Inactive"],
  suspended: ["Suspended"],
};


const addDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

// ─────────────────────────────────────────────
//  Plans
// ─────────────────────────────────────────────
export async function listPlans(includeInactive = false) {
  let q = supabaseAdmin
    .from("plans")
    .select("id, code, name, price_per_student_paise, student_limit, staff_limit, campus_limit, storage_gb, sort_order, is_active")
    .order("sort_order", { ascending: true });
  if (!includeInactive) q = q.eq("is_active", true);
  const rows = check(await q) as { code: string }[];
  // a plan made for one school is not offered to the others
  return includeInactive ? rows : rows.filter((p) => !p.code.startsWith(CUSTOM_PREFIX));
}

export const CUSTOM_PREFIX = "custom-";
async function createCustomPlan(c: NonNullable<SchoolInput["custom_plan"]>): Promise<{ id: string }> {
  const code = `${CUSTOM_PREFIX}${randomUUID().slice(0, 8)}`;
  const row = check(await supabaseAdmin.from("plans").insert({ code, name: c.name, price_per_student_paise: c.price_per_student_paise, student_limit: c.student_limit, sort_order: 900, show_on_pricing: false }).select("id").single()) as { id: string };
  try {
    await setPlanModules(code, c.module_codes);
  } catch (err) {
    await supabaseAdmin.from("plans").delete().eq("id", row.id);
    throw err;
  }
  return row;
}

async function planByCode(code: string): Promise<{ id: string }> {
  const plan = check(
    await supabaseAdmin.from("plans").select("id").eq("code", code).eq("is_active", true).maybeSingle()
  ) as { id: string } | null;
  if (!plan) throw new HttpError(400, `Unknown plan '${code}'.`);
  return plan;
}

// ─────────────────────────────────────────────
//  Dashboard (all read models in one round trip)
// ─────────────────────────────────────────────
export async function getDashboardSummary() {
  const [schools, userCounts, plans, teamRes, pendingUsers] = await Promise.all([
    supabaseAdmin
      .from("platform_school_overview")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(5000),
    supabaseAdmin.from("platform_user_counts").select("institution_id, role, n"),
    listPlans(),
    supabaseAdmin
      .from("user_profiles")
      .select("*", { count: "exact", head: true })
      .is("institution_id", null)
      .eq("status", "active"),
    supabaseAdmin.from("user_profiles").select("*", { count: "exact", head: true }).eq("status", "pending"),
  ]);

  return {
    generatedAt: new Date().toISOString(),
    schools: check(schools),
    userCounts: check(userCounts),
    plans,
    platformTeam: teamRes.count ?? 0,
    pendingUsers: pendingUsers.count ?? 0,
  };
}

// ─────────────────────────────────────────────
//  Schools
// ─────────────────────────────────────────────
export async function listSchools(query: Record<string, unknown>) {
  const p = parsePage(query);
  const group = typeof query.group === "string" ? GROUPS[query.group] : undefined;

  const apply = (q: any) => {
    const search = safeSearch(query.search);
    if (search) q = q.or(`name.ilike.%${search}%,code.ilike.%${search}%,city.ilike.%${search}%,branch.ilike.%${search}%`);
    if (query.plan) q = q.eq("plan_code", String(query.plan));
    if (query.board) q = q.eq("board", String(query.board));
    if (query.state) q = q.eq("state", String(query.state));
    return q;
  };

  let list = apply(
    supabaseAdmin.from("platform_school_overview").select("*", { count: "exact" })
  )
    .order("created_at", { ascending: false })
    .range(p.from, p.to);
  if (group) list = list.in("status", group);
  else if (query.status) list = list.eq("status", String(query.status));

  const groupCount = (statuses: SchoolStatus[]) =>
    apply(supabaseAdmin.from("platform_school_overview").select("*", { count: "exact", head: true })).in("status", statuses);

  const [res, pending, active, inactive, suspended] = await Promise.all([
    list,
    groupCount(GROUPS.pending),
    groupCount(GROUPS.active),
    groupCount(GROUPS.inactive),
    groupCount(GROUPS.suspended),
  ]);
  const rows = check(res) as { id: string }[];

  // how many campuses each school on this page has, and how many there are in all
  const [camp, campTotal] = await Promise.all([
    rows.length ? supabaseAdmin.from("campuses").select("institution_id").in("institution_id", rows.map((r) => r.id)).limit(10_000) : Promise.resolve({ data: [] }),
    supabaseAdmin.from("campuses").select("*", { count: "exact", head: true }),
  ]);
  const perSchool = new Map<string, number>();
  for (const c of ((camp.data ?? []) as { institution_id: string }[])) perSchool.set(c.institution_id, (perSchool.get(c.institution_id) ?? 0) + 1);
  const items = rows.map((r) => ({ ...r, campuses: perSchool.get(r.id) ?? 0 }));

  return {
    items,
    total: res.count ?? 0,
    page: p.page,
    pageSize: p.pageSize,
    counts: {
      all: (pending.count ?? 0) + (active.count ?? 0) + (inactive.count ?? 0),
      pending: pending.count ?? 0,
      active: active.count ?? 0,
      inactive: inactive.count ?? 0,
      suspended: suspended.count ?? 0,
      campuses: campTotal.count ?? 0,
    },
  };
}

export async function getSchool(id: string) {
  const [overview, institution, campuses, history, users] = await Promise.all([
    supabaseAdmin.from("platform_school_overview").select("*").eq("id", id).maybeSingle(),
    supabaseAdmin.from("institutions").select("address, website, logo_url, gst_number").eq("id", id).maybeSingle(),
    supabaseAdmin.from("campuses").select("id, code, name, city, state").eq("institution_id", id).order("created_at"),
    supabaseAdmin
      .from("subscriptions")
      .select("id, started_on, renews_on, trial_ends_on, ended_on, is_current, plans:plan_id(code, name)")
      .eq("institution_id", id)
      .order("created_at", { ascending: false }),
    supabaseAdmin.from("platform_user_counts").select("role, n").eq("institution_id", id),
  ]);

  const school = check(overview);
  if (!school) throw new HttpError(404, "School not found.");
  return {
    school: { ...school, ...(check(institution) ?? {}) },
    campuses: check(campuses),
    subscriptions: check(history),
    userCounts: check(users),
  };
}

export interface SchoolInput {
  code?: string;
  name: string;
  type?: string;
  board?: string | null;
  branch?: string | null;
  city?: string | null;
  state?: string | null;
  contact_name?: string | null;
  contact_email?: string | null;
  contact_phone?: string | null;
  address?: string | null;
  website?: string | null;
  gst_number?: string | null;
  plan_code?: string;
  status?: "Pending" | "Trial" | "Active";
  /** Length of this school's free trial, instead of the platform default. */
  trial_days?: number;
  /** A plan made for this school only, instead of one of the listed plans. */
  custom_plan?: { name: string; price_per_student_paise: number; student_limit: number | null; module_codes: string[] };
  /** Optional first administrator for the school. */
  admin?: { first_name: string; last_name: string; email: string; phone?: string; password: string };
}

/** The first of NAR, NAR2, NAR3 … that no school uses yet. */
async function freeCode(base: string): Promise<string> {
  const rows = check(await supabaseAdmin.from("institutions").select("code").like("code", `${base}%`).limit(1000)) as { code: string }[];
  const used = new Set(rows.map((r) => r.code.toUpperCase()));
  let code = base; for (let n = 2; used.has(code); n += 1) code = `${base}${n}`;
  return code;
}

export async function createSchool(input: SchoolInput, actorProfileId?: string) {
  // the same school is not registered twice: same UDISE+ code, or same name and branch; and its admin email is not in use
  const dupe = async (column: string, value: string) => (check(await supabaseAdmin.from("institutions").select("id, name").eq(column, value).is("deleted_at", null).limit(1)) as { name: string }[])[0];
  const input_ = input as unknown as { udise_code?: string | null; branch?: string | null };
  if (input_.udise_code) { const d = await dupe("udise_code", input_.udise_code); if (d) throw new HttpError(409, `UDISE code: ${d.name} is already registered with this UDISE+ code.`); }
  { let q = supabaseAdmin.from("institutions").select("id").ilike("name", input.name.trim()).is("deleted_at", null); q = input_.branch ? q.ilike("branch", input_.branch.trim()) : q.is("branch", null); if ((check(await q.limit(1)) as unknown[]).length) throw new HttpError(409, "School name: a school with this name and branch is already registered."); }
  if (input.admin?.email) { const e = check(await supabaseAdmin.from("user_profiles").select("id").ilike("email", input.admin.email.trim()).limit(1)) as unknown[]; if (e.length) throw new HttpError(409, "Admin email: that email already has an account."); }
  let code = (input.code || input.name.replace(/[^a-zA-Z]/g, "").substring(0, 3)).toUpperCase();
  if (code.length < 2) throw new HttpError(400, "School code must be at least 2 characters.");
  if (!input.code) code = await freeCode(code); // branches of one school start with the same letters

  const trialDays = input.trial_days ?? await getSetting<number>("general.trial_days", 14);
  const status = input.status ?? "Trial";
  const custom = input.custom_plan ? await createCustomPlan(input.custom_plan) : null;
  const plan = custom ?? await planByCode(input.plan_code ?? "standard");
  const { plan_code: _p, status: _s, code: _c, admin, trial_days: _t, custom_plan: _cp, ...fields } = input;
  const dropPlan = async () => { if (custom) await supabaseAdmin.from("plans").delete().eq("id", custom.id); };

  const made = await supabaseAdmin.from("institutions").insert({ ...fields, code, status }).select("id").single();
  if (made.error) await dropPlan();
  const inst = check(made) as { id: string };
  try { const { seedSchoolDefaults } = await import("../school/defaults.service"); await seedSchoolDefaults(inst.id); } catch (e) { console.error("Default school data not added:", e); }

  const sub = await supabaseAdmin.from("subscriptions").insert({
    institution_id: inst.id,
    plan_id: plan.id,
    trial_ends_on: status === "Trial" ? addDays(trialDays) : null,
    renews_on: status === "Active" ? addDays(365) : null,
    created_by: actorProfileId ?? null,
  });
  if (sub.error) {
    await supabaseAdmin.from("institutions").delete().eq("id", inst.id);
    await dropPlan();
    throw new HttpError(500, sub.error.message);
  }

  if (admin) {
    try {
      await createUser({ ...admin, role: "InstitutionAdmin", institution_id: inst.id, must_change_password: true });
    } catch (err) {
      // do not leave a half-created school behind
      await supabaseAdmin.from("institutions").delete().eq("id", inst.id);
      await dropPlan();
      throw err;
    }
    // the welcome email never contains the password: the administrator was given it separately
    notifySchoolSafely("welcome", inst.id, { admin_name: admin.first_name }, { onlyEmail: { email: admin.email, name: admin.first_name }, relatedType: "school", relatedId: inst.id, dedupe: `welcome:${inst.id}`, channels: ["email"] });
  }
  const created = await getSchool(inst.id);
  emitEvent("school.registered", { id: inst.id, code: created.school.code, name: created.school.name, status: created.school.status, plan: created.school.plan_code });
  return created;
}

export async function updateSchool(id: string, patch: Partial<SchoolInput>) {
  const { plan_code: _p, status: _s, code: _c, ...fields } = patch;
  const data = check(
    await supabaseAdmin.from("institutions").update(fields).eq("id", id).is("deleted_at", null).select("id").maybeSingle()
  );
  if (!data) throw new HttpError(404, "School not found.");
  return getSchool(id);
}

export async function setSchoolStatus(id: string, status: SchoolStatus) {
  if (status === "Pending") throw new HttpError(400, "A school cannot be moved back to Pending.");

  const current = check(
    await supabaseAdmin.from("institutions").select("status").eq("id", id).is("deleted_at", null).maybeSingle()
  ) as { status: SchoolStatus } | null;
  if (!current) throw new HttpError(404, "School not found.");
  if (current.status === status) return getSchool(id);
  const trialDays = await getSetting<number>("general.trial_days", 14);

  check(await supabaseAdmin.from("institutions").update({ status }).eq("id", id).select("id").single());
  clearEntitlementCache(id);
  emitEvent("school.status_changed", { id, from: current.status, to: status });

  // keep the current subscription's dates consistent with the new status
  const sub = check(
    await supabaseAdmin.from("subscriptions").select("id, renews_on, trial_ends_on").eq("institution_id", id).eq("is_current", true).maybeSingle()
  ) as { id: string; renews_on: string | null; trial_ends_on: string | null } | null;
  if (sub) {
    const patch: Record<string, string | null> = {};
    if (status === "Trial" && !sub.trial_ends_on) patch.trial_ends_on = addDays(trialDays);
    if (status === "Active") {
      patch.trial_ends_on = null;
      if (!sub.renews_on) patch.renews_on = addDays(365);
    }
    if (Object.keys(patch).length) {
      check(await supabaseAdmin.from("subscriptions").update(patch).eq("id", sub.id).select("id").single());
    }
  }
  return getSchool(id);
}

export async function changeSchoolPlan(id: string, planCode: string, actorProfileId?: string) {
  const plan = await planByCode(planCode);
  const current = check(
    await supabaseAdmin
      .from("subscriptions")
      .select("id, plan_id, renews_on, trial_ends_on")
      .eq("institution_id", id)
      .eq("is_current", true)
      .maybeSingle()
  ) as { id: string; plan_id: string; renews_on: string | null; trial_ends_on: string | null } | null;

  if (current?.plan_id === plan.id) return getSchool(id);

  const exists = check(await supabaseAdmin.from("institutions").select("id").eq("id", id).maybeSingle());
  if (!exists) throw new HttpError(404, "School not found.");

  if (current) {
    check(
      await supabaseAdmin
        .from("subscriptions")
        .update({ is_current: false, ended_on: addDays(0) })
        .eq("id", current.id)
        .select("id")
        .single()
    );
  }
  const res = await supabaseAdmin.from("subscriptions").insert({
    institution_id: id,
    plan_id: plan.id,
    renews_on: current?.renews_on ?? null,
    trial_ends_on: current?.trial_ends_on ?? null,
    created_by: actorProfileId ?? null,
  });
  if (res.error) {
    // restore the previous subscription so the school is never left without one
    if (current) await supabaseAdmin.from("subscriptions").update({ is_current: true, ended_on: null }).eq("id", current.id);
    throw new HttpError(500, res.error.message);
  }
  clearEntitlementCache(id);
  emitEvent("subscription.changed", { school_id: id, plan: planCode });
  return getSchool(id);
}
