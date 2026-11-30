import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { invalidate } from "../../lib/cache-bus";
import { getEntitlements } from "../../lib/entitlements";
import { GROUP_ROLE } from "../../lib/group-role";
import { createUser, updateUser } from "./admin.service";
import { generatePassword } from "./users-mgmt.service";
import { leftOut } from "../management/access";
import { ROLES, ROLE_KEYS } from "../management/roles";

const text = (min: number, max: number, message: string) => z.string().trim().min(min, message).max(max);
const uid = z.string().uuid("Invalid id.");
const MONTH_DAY = /^([1-9]|1\d|2[0-8]) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)$/;
const whole = (min: number, max: number) => z.number().int().min(min).max(max).nullable();

export const rulesSchema = z.object({
  fee_cap_pct: whole(0, 100), late_grace: whole(0, 60), late_per_day: whole(0, 100000), late_max: whole(0, 10_000_000), sibling_pct: whole(0, 50), staff_pct: whole(0, 100),
  instalment_dates: z.array(z.string().regex(MONTH_DAY, "Write dates like 10 Apr, with a day from 1 to 28.")).min(1).max(4).nullable(),
}).partial();

async function group(id: string) {
  const g = check(await supabaseAdmin.from("edu_groups").select("id, name").eq("id", id).maybeSingle()) as { id: string; name: string } | null;
  if (!g) throw new HttpError(404, "Education group not found.");
  return g;
}
const one = <T>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? (v[0] ?? null) : (v ?? null));

export async function list() {
  const [groups, entities, links, members, policies, schools] = await Promise.all([
    supabaseAdmin.from("edu_groups").select("id, name, status, fee_cap_pct, late_grace, late_per_day, late_max, sibling_pct, staff_pct, instalment_dates").order("name"),
    supabaseAdmin.from("edu_legal_entities").select("id, group_id, name, kind").order("name"),
    supabaseAdmin.from("edu_group_schools").select("group_id, institution_id, institution_name, kind, legal_entity_id").order("institution_name"),
    supabaseAdmin.from("edu_group_members").select("group_id, profile_id, title, role_key, user_profiles:profile_id(first_name, last_name, email, status)"),
    supabaseAdmin.from("edu_policies").select("id, group_id, title, note, issued_on").order("issued_on"),
    supabaseAdmin.from("institutions").select("id, name, branch, code, type, status").is("deleted_at", null).order("name").limit(5000),
  ]);
  const S = check(schools) as { id: string; name: string; branch: string | null; code: string; type: string | null; status: string }[];
  const L = check(links) as { group_id: string; institution_id: string; institution_name: string; kind: string; legal_entity_id: string | null }[];
  const linked = await Promise.all(L.map(async (l) => {
    const s = S.find((x) => x.id === l.institution_id);
    const ent = await getEntitlements(l.institution_id);
    return { ...l, name: s?.name ?? "", branch: s?.branch ?? "", code: s?.code ?? "", status: ent.status, left_out: leftOut(ent.status, !s, ent.modules) };
  }));
  const M = check(members) as unknown as { group_id: string; profile_id: string; title: string; role_key: keyof typeof ROLES; user_profiles: { first_name: string; last_name: string; email: string; status: string } | { first_name: string; last_name: string; email: string; status: string }[] | null }[];
  const E = check(entities) as { id: string; group_id: string; name: string; kind: string }[];
  const P = check(policies) as { id: string; group_id: string; title: string; note: string; issued_on: string }[];
  return {
    roles: ROLE_KEYS.map((key) => ({ key, label: ROLES[key].label, modules: ROLES[key].modules })),
    items: (check(groups) as ({ id: string; name: string; status: string } & Record<string, unknown>)[]).map((g) => ({
      ...g,
      entities: E.filter((e) => e.group_id === g.id),
      schools: linked.filter((l) => l.group_id === g.id),
      members: M.filter((m) => m.group_id === g.id).map((m) => { const p = one(m.user_profiles); return { profile_id: m.profile_id, title: m.title, role: ROLES[m.role_key]?.label ?? ROLES.chairman.label, name: p ? `${p.first_name} ${p.last_name}`.trim() : "", email: p?.email ?? "", status: p?.status ?? "" }; }),
      policies: P.filter((p) => p.group_id === g.id),
    })),
    free_schools: S.filter((s) => !L.some((l) => l.institution_id === s.id)).map((s) => ({ id: s.id, name: s.name, branch: s.branch ?? "", code: s.code, type: s.type ?? "" })),
  };
}

export async function createGroup(input: unknown, actor?: string) {
  const i = z.object({ name: text(2, 160, "Enter the group's name.") }).strict().parse(input);
  return check(await supabaseAdmin.from("edu_groups").insert({ name: i.name, created_by: actor ?? null }).select("id").single());
}

export async function updateGroup(id: string, input: unknown) {
  const i = rulesSchema.extend({ name: text(2, 160, "Enter the group's name.").optional(), status: z.enum(["Active", "Inactive"]).optional() }).strict().parse(input);
  await group(id);
  if (Object.keys(i).length) check(await supabaseAdmin.from("edu_groups").update(i).eq("id", id).select("id"));
  invalidate("management");
  return { ok: true };
}

export async function addEntity(id: string, input: unknown) {
  const i = z.object({ name: text(2, 160, "Enter the legal entity's name."), kind: z.enum(["Trust", "Society", "Company"]) }).strict().parse(input);
  await group(id);
  return check(await supabaseAdmin.from("edu_legal_entities").insert({ group_id: id, ...i }).select("id").single());
}
export async function removeEntity(id: string, entity: string) {
  const r = check(await supabaseAdmin.from("edu_legal_entities").delete().eq("id", entity).eq("group_id", id).select("id")) as unknown[];
  if (!r.length) throw new HttpError(404, "Not found.");
  return { ok: true };
}

/** Adds a school to the group, or changes how it is shown. A school can be in one group only. */
export async function saveSchool(id: string, input: unknown) {
  const i = z.object({ institution_id: uid, institution_name: text(2, 160, "Enter the institution's name."), kind: z.enum(["School", "College"]), legal_entity_id: uid.nullable().optional() }).strict().parse(input);
  await group(id);
  const [school, link, entity] = await Promise.all([
    supabaseAdmin.from("institutions").select("id").eq("id", i.institution_id).is("deleted_at", null).maybeSingle(),
    supabaseAdmin.from("edu_group_schools").select("group_id").eq("institution_id", i.institution_id).maybeSingle(),
    i.legal_entity_id ? supabaseAdmin.from("edu_legal_entities").select("id").eq("id", i.legal_entity_id).eq("group_id", id) : Promise.resolve({ data: [], error: null }),
  ]);
  if (!check(school)) throw new HttpError(404, "School not found.");
  const at = check(link) as { group_id: string } | null;
  if (at && at.group_id !== id) throw new HttpError(409, "That school already belongs to another education group.");
  if (i.legal_entity_id && !(check(entity) as unknown[]).length) throw new HttpError(400, "That legal entity does not belong to this group.");
  const row = { institution_name: i.institution_name, kind: i.kind, legal_entity_id: i.legal_entity_id ?? null };
  if (at) check(await supabaseAdmin.from("edu_group_schools").update(row).eq("institution_id", i.institution_id).eq("group_id", id).select("institution_id"));
  else check(await supabaseAdmin.from("edu_group_schools").insert({ ...row, institution_id: i.institution_id, group_id: id }).select("institution_id"));
  invalidate("management");
  return { ok: true };
}
export async function removeSchool(id: string, school: string) {
  const r = check(await supabaseAdmin.from("edu_group_schools").delete().eq("institution_id", school).eq("group_id", id).select("institution_id")) as unknown[];
  if (!r.length) throw new HttpError(404, "Not found.");
  invalidate("management");
  return { ok: true };
}

/** A new management login. The temporary password is returned once and must be replaced at first sign-in. */
export async function addMember(id: string, input: unknown, actorRole?: string) {
  const i = z.object({ first_name: text(1, 100, "Enter the first name."), last_name: text(1, 100, "Enter the last name."), email: z.string().trim().toLowerCase().email("Enter a valid email."), title: text(2, 60, "Enter a title, such as Chairman."), role_key: z.enum(ROLE_KEYS).default("chairman"), legal_entity_id: uid.nullable().optional() }).strict().parse(input);
  await group(id);
  if (i.legal_entity_id) {
    const own = check(await supabaseAdmin.from("edu_legal_entities").select("id").eq("id", i.legal_entity_id).eq("group_id", id)) as unknown[];
    if (!own.length) throw new HttpError(400, "That legal entity does not belong to this group.");
  }
  if (i.role_key === "trustee" && !i.legal_entity_id) throw new HttpError(400, "Choose the legal entity this trustee belongs to.");
  const password = generatePassword();
  const user = (await createUser({ email: i.email, password, first_name: i.first_name, last_name: i.last_name, role: GROUP_ROLE, institution_id: null, must_change_password: true }, actorRole)) as unknown as { id: string; auth_user_id: string };
  const linked = await supabaseAdmin.from("edu_group_members").insert({ profile_id: user.id, group_id: id, title: i.title, role_key: i.role_key, legal_entity_id: i.legal_entity_id ?? null }).select("profile_id");
  if (linked.error) {
    await supabaseAdmin.from("user_profiles").delete().eq("id", user.id);
    await supabaseAdmin.auth.admin.deleteUser(user.auth_user_id);
    check(linked);
  }
  return { email: i.email, temporary_password: password };
}
/** Takes the person out of the group and switches their login off. */
export async function removeMember(id: string, profile: string, actor?: string) {
  const r = check(await supabaseAdmin.from("edu_group_members").delete().eq("profile_id", profile).eq("group_id", id).select("profile_id")) as unknown[];
  if (!r.length) throw new HttpError(404, "Not found.");
  await updateUser(profile, actor, { status: "suspended" });
  return { ok: true };
}

export async function addPolicy(id: string, input: unknown) {
  const i = z.object({ title: text(3, 160, "Enter the policy's title."), note: z.string().trim().max(500).default(""), issued_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a date.") }).strict().parse(input);
  await group(id);
  return check(await supabaseAdmin.from("edu_policies").insert({ group_id: id, ...i }).select("id").single());
}
export async function removePolicy(id: string, policy: string) {
  const r = check(await supabaseAdmin.from("edu_policies").delete().eq("id", policy).eq("group_id", id).select("id")) as unknown[];
  if (!r.length) throw new HttpError(404, "Not found.");
  return { ok: true };
}
