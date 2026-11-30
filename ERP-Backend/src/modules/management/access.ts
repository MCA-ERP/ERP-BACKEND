import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { getEntitlements } from "../../lib/entitlements";
import { ROLES, inScope, type Page, type RoleKey, type Scope, type Write } from "./roles";

/**
 * Who a management login may see. The list of schools is read from the signed-in person's membership, which only the
 * platform team writes. A school id sent by the browser is only ever a filter on that list, never an addition to it.
 */
export const MANAGEMENT_MODULE = "management_portal";

export interface Member {
  id: string; name: string; branch: string; code: string; board: string; city: string; since: number | null; status: string;
  /** The institution this school is a branch of, and whether it is a school or a college. */
  institution: string; kind: "School" | "College"; entity_id: string | null;
  /** What tables call this school: its branch where the group has one institution, else the institution (and branch). */
  label: string;
  /** The same in a few letters, for the columns of a matrix. */
  short: string;
  modules: string[];
  /** An expired school can be read but nothing is written to it. */
  writable: boolean;
}
export interface FeeRules { fee_cap_pct: number | null; late_grace: number | null; late_per_day: number | null; late_max: number | null; sibling_pct: number | null; staff_pct: number | null; instalment_dates: string[] | null }
export interface Targets { target_fee_pct: number | null; target_attendance_pct: number | null; target_average_pct: number | null; targets_set_on: string | null }
export interface Group {
  id: string; name: string; title: string; rules: FeeRules; targets: Targets;
  role: RoleKey; scope: Scope; pages: readonly Page[]; writes: readonly Write[];
  /** The legal entity a login limited to one is tied to. */
  entity: string | null;
  /** The schools this login sees, with only the figures its role may see. */
  members: Member[];
  /** Every counted school of the group, for shares that are worked out across the whole group. */
  all: Member[];
  excluded: { name: string; reason: string }[];
}

interface SchoolLink {
  institution_id: string; legal_entity_id: string | null; institution_name: string; kind: "School" | "College";
  institutions: { name: string; code: string; branch: string | null; board: string | null; city: string | null; established_year: number | null; status: string; deleted_at: string | null } | null;
}

/** Why a linked school is left out of the group views, or null when it counts. */
export function leftOut(status: string, deleted: boolean, modules: string[]): string | null {
  if (deleted) return "Removed";
  if (status === "Pending" || status === "Suspended" || status === "Inactive") return `This school is ${status.toLowerCase()}.`;
  if (!modules.includes(MANAGEMENT_MODULE)) return "Its plan does not include Management / Education Group.";
  return null;
}

/** "Banyan Grove Public School" → "BGPS". */
export const initials = (name: string) => name.split(/\s+/).filter((w) => /^[A-Za-z]/.test(w)).map((w) => w[0].toUpperCase()).join("").slice(0, 5) || name.slice(0, 3).toUpperCase();

export function labelled<T extends { institution: string; branch: string; name: string }>(list: T[]): (T & { label: string; short: string })[] {
  const names = new Set(list.map((m) => m.institution));
  return list.map((m) => {
    const siblings = list.filter((x) => x.institution === m.institution).length;
    const branch = m.branch || m.name;
    const few = initials(m.institution);
    return { ...m, label: names.size === 1 ? branch : siblings > 1 ? `${m.institution} · ${branch}` : m.institution, short: names.size === 1 ? branch : siblings > 1 ? `${few} ${branch}` : few };
  });
}

export async function groupOf(profile: string): Promise<Group> {
  const mine = check(await supabaseAdmin.from("edu_group_members").select("group_id, title, role_key, legal_entity_id, edu_groups:group_id(id, name, status, fee_cap_pct, late_grace, late_per_day, late_max, sibling_pct, staff_pct, instalment_dates, target_fee_pct, target_attendance_pct, target_average_pct, targets_set_on)").eq("profile_id", profile).maybeSingle()) as unknown as
    { group_id: string; title: string; role_key: RoleKey | null; legal_entity_id: string | null; edu_groups: ({ id: string; name: string; status: string } & FeeRules & Targets) | null } | null;
  const g = mine?.edu_groups;
  if (!mine || !g) throw new HttpError(403, "Your login is not linked to an education group. Contact My Class Assist support.");
  if (g.status !== "Active") throw new HttpError(403, "This education group is switched off. Contact My Class Assist support.");
  const links = check(await supabaseAdmin.from("edu_group_schools").select("institution_id, legal_entity_id, institution_name, kind, institutions:institution_id(name, code, branch, board, city, established_year, status, deleted_at)").eq("group_id", mine.group_id).order("institution_name")) as unknown as SchoolLink[];
  const checked = await Promise.all(links.map(async (l) => ({ l, ent: await getEntitlements(l.institution_id) })));
  const members: Omit<Member, "label" | "short">[] = [];
  const excluded: Group["excluded"] = [];
  for (const { l, ent } of checked) {
    const i = l.institutions;
    if (!i) continue;
    const why = leftOut(ent.status, !!i.deleted_at, ent.modules);
    if (why) { excluded.push({ name: [i.name, i.branch].filter(Boolean).join(" · "), reason: why }); continue; }
    members.push({ id: l.institution_id, name: i.name, branch: i.branch ?? "", code: i.code, board: i.board ?? "", city: i.city ?? "", since: i.established_year, status: ent.status, institution: l.institution_name, kind: l.kind, entity_id: l.legal_entity_id, modules: ent.modules, writable: ent.status !== "Expired" });
  }
  if (!members.length) throw new HttpError(403, excluded.length ? "None of this group's schools has the Management / Education Group module in an active plan." : "No school has been added to this education group yet.");
  // what the role may see, read afresh so a change on Access by Role applies at once
  const key: RoleKey = mine.role_key && mine.role_key in ROLES ? mine.role_key : "chairman";
  const role = ROLES[key];
  const set = key === "chairman" ? null : (check(await supabaseAdmin.from("edu_role_scopes").select("scope").eq("group_id", mine.group_id).eq("role_key", key).maybeSingle()) as { scope: Scope } | null);
  const scope = set && role.scopes.includes(set.scope) ? set.scope : role.scope;
  const all = labelled(members);
  const visible = inScope(all, scope, mine.legal_entity_id).map((m) => (role.data ? { ...m, modules: m.modules.filter((c) => role.data!.includes(c)) } : m));
  if (!visible.length) throw new HttpError(403, "Your role has no school to show in this group. Ask the Chairman to check Access by Role.");
  return {
    id: g.id, name: g.name, title: mine.title,
    rules: { fee_cap_pct: g.fee_cap_pct, late_grace: g.late_grace, late_per_day: g.late_per_day, late_max: g.late_max, sibling_pct: g.sibling_pct, staff_pct: g.staff_pct, instalment_dates: g.instalment_dates },
    targets: { target_fee_pct: g.target_fee_pct, target_attendance_pct: g.target_attendance_pct, target_average_pct: g.target_average_pct, targets_set_on: g.targets_set_on },
    role: key, scope, entity: mine.legal_entity_id, pages: role.pages, writes: role.writes, members: visible, all, excluded: scope === "group" ? excluded : [],
  };
}

/** The member schools a request is about: all of them, or the one asked for if it is a member. */
export function pick(group: Group, school?: unknown): Member[] {
  if (school === undefined || school === null || school === "") return group.members;
  return [member(group, school)];
}
export function member(group: Group, school: unknown): Member {
  const m = group.members.find((x) => x.id === school);
  if (!m) throw new HttpError(403, "That school is not in your education group.");
  return m;
}
