import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { invalidate } from "../../lib/cache-bus";
import { feeSettings, saveInstallments, saveLateFee, yearStart } from "../school/fees.service";
import { getSettings, saveSettings } from "../school/settings.service";
import { member, type Group, type Member } from "./access";
import { today } from "./facts";

/**
 * What the management may change: push group fee rules and policies to member schools, and give a certificate's renewal
 * to someone in that school. Every change goes to a school in the signed-in person's own group, is written to the audit
 * log against that school, and the school is told through its help desk.
 */
export interface Actor { profile: string; email: string; name: string; ip: string }

export async function audit(actor: Actor, school: Member, group: Group, action: string, data: Record<string, unknown>) {
  check(await supabaseAdmin.from("audit_logs").insert({ actor_id: actor.profile, actor_email: actor.email, institution_id: school.id, action, entity_name: "management", entity_id: group.id, new_data: { group: group.name, ...data }, ip_address: actor.ip }).select("id"));
}
/** A line in the school's help desk, so the School Admin sees what the management did. */
export async function tell(actor: Actor, school: Member, group: Group, subject: string, assignee?: string) {
  check(await supabaseAdmin.from("hd_tickets").insert({ institution_id: school.id, subject: subject.slice(0, 250), category: "Group management", raised_by_name: `${actor.name} (${group.title})`.slice(0, 150), raised_by_kind: "Staff", assigned_name: assignee ?? null, created_by: actor.profile }).select("id"));
}
const writable = (list: Member[]) => list.filter((m) => m.writable);

// ═════════════ fee rule templates ═════════════
export type RuleKey = "cap" | "late" | "sibling" | "staff" | "instalments";
const KEYS = ["cap", "late", "sibling", "staff", "instalments"] as const;
const rupees = (n: number) => `₹${n.toLocaleString("en-IN")}`;

export function templates(r: Group["rules"]): { key: RuleKey; rule: string; setting: string }[] {
  const out: { key: RuleKey; rule: string; setting: string }[] = [];
  if (r.fee_cap_pct !== null) out.push({ key: "cap", rule: "Annual fee increase cap", setting: `${r.fee_cap_pct}%` });
  if (r.late_grace !== null && r.late_per_day !== null && r.late_max !== null) out.push({ key: "late", rule: "Late fee", setting: `${rupees(r.late_per_day)} a day after ${r.late_grace} days, max ${rupees(r.late_max)}` });
  if (r.sibling_pct !== null) out.push({ key: "sibling", rule: "Sibling discount", setting: `${r.sibling_pct}% on tuition for the 2nd child` });
  if (r.staff_pct !== null) out.push({ key: "staff", rule: "Staff children", setting: `${r.staff_pct}% on tuition` });
  if (r.instalment_dates?.length) out.push({ key: "instalments", rule: "Instalments", setting: `${r.instalment_dates.length} a year (${r.instalment_dates.map((d) => d.split(" ")[1]).join(", ")})` });
  return out;
}

/** An equal split of the year's fee over n instalments that adds up to 100. */
export const split = (n: number) => Array.from({ length: n }, (_, i) => Math.floor(100 / n) + (i < 100 % n ? 1 : 0));

async function adopted(group: Group, m: Member, key: RuleKey): Promise<boolean> {
  const r = group.rules;
  if (key === "cap") {
    const row = check(await supabaseAdmin.from("edu_fee_cap_adoptions").select("cap_pct").eq("group_id", group.id).eq("institution_id", m.id).maybeSingle()) as { cap_pct: number } | null;
    return row?.cap_pct === r.fee_cap_pct;
  }
  if (key === "late") { const s = await feeSettings(m.id); return s.late_enabled && s.late_grace === r.late_grace && s.late_per_day === r.late_per_day && s.late_max === r.late_max; }
  if (key === "instalments") { const s = await feeSettings(m.id); return s.due_dates.join("|") === (r.instalment_dates ?? []).join("|"); }
  const s = (await getSettings(m.id, "fee_rules")) as { sibling_discount: number; staff_concession: number };
  return key === "sibling" ? s.sibling_discount === r.sibling_pct : s.staff_concession === r.staff_pct;
}

export async function feeRules(group: Group) {
  const list = templates(group.rules);
  return {
    schools: group.members.map((m) => ({ id: m.id, label: m.short })),
    rules: await Promise.all(list.map(async (t) => {
      // null: the school has no Fee Management, so the rule does not apply to it
      const by = await Promise.all(group.members.map(async (m) => (m.modules.includes("fees") ? adopted(group, m, t.key) : null)));
      return { ...t, adopted: by, can_apply: by.some((x, i) => x === false && group.members[i].writable) };
    })),
  };
}

async function applyOne(group: Group, m: Member, key: RuleKey, actor: Actor): Promise<string | null> {
  const r = group.rules;
  if (key === "cap") {
    check(await supabaseAdmin.from("edu_fee_cap_adoptions").upsert({ group_id: group.id, institution_id: m.id, cap_pct: r.fee_cap_pct, adopted_on: today(), adopted_by: actor.profile }, { onConflict: "group_id,institution_id" }).select("institution_id"));
    return null;
  }
  if (key === "late") { const s = await feeSettings(m.id); await saveLateFee(m.id, { enabled: true, grace: r.late_grace, per_day: r.late_per_day, max: r.late_max, waive: s.late_waive }); return null; }
  if (key === "instalments") {
    const dates = r.instalment_dates ?? [];
    const s = await feeSettings(m.id);
    // money already paid is held against this year's instalments, so their number cannot change under it
    if (s.terms.length !== dates.length) {
      const paid = await supabaseAdmin.from("fee_payments").select("id", { count: "exact", head: true }).eq("institution_id", m.id).eq("status", "Paid").gte("paid_on", await yearStart(m.id));
      check({ data: null, error: paid.error });
      if (paid.count) return `Fees are already collected this year on ${s.terms.length} instalments. Change it from the next academic year.`;
    }
    await saveInstallments(m.id, { terms: s.terms.length === dates.length ? s.terms : split(dates.length), due_dates: dates, year_discount: s.year_discount, reminders: s.reminders });
    return null;
  }
  await saveSettings(m.id, "fee_rules", key === "sibling" ? { sibling_discount: r.sibling_pct } : { staff_concession: r.staff_pct });
  return null;
}

export async function applyRule(group: Group, key: unknown, actor: Actor) {
  const k = z.enum(KEYS).parse(key);
  const t = templates(group.rules).find((x) => x.key === k);
  if (!t) throw new HttpError(404, "The group has not set this rule.");
  const applied: string[] = []; const skipped: { school: string; reason: string }[] = [];
  for (const m of group.members) {
    if (!m.modules.includes("fees")) continue;
    if (await adopted(group, m, k)) continue;
    if (!m.writable) { skipped.push({ school: m.label, reason: "The subscription has expired." }); continue; }
    const why = await applyOne(group, m, k, actor);
    if (why) { skipped.push({ school: m.label, reason: why }); continue; }
    await audit(actor, m, group, "MANAGEMENT fee rule applied", { rule: t.rule, setting: t.setting });
    await tell(actor, m, group, `Group fee rule applied: ${t.rule} — ${t.setting}`);
    applied.push(m.label);
  }
  invalidate("management");
  return { applied, skipped };
}

// ═════════════ group policies ═════════════
export async function policies(group: Group) {
  const list = check(await supabaseAdmin.from("edu_policies").select("id, title, note, issued_on").eq("group_id", group.id).order("issued_on")) as { id: string; title: string; note: string; issued_on: string }[];
  const done = list.length ? (check(await supabaseAdmin.from("edu_policy_adoptions").select("policy_id, institution_id").in("policy_id", list.map((p) => p.id))) as { policy_id: string; institution_id: string }[]) : [];
  return {
    schools: group.members.map((m) => ({ id: m.id, label: m.short })),
    items: list.map((p) => {
      const by = group.members.map((m) => done.some((d) => d.policy_id === p.id && d.institution_id === m.id));
      return { ...p, adopted: by, can_push: by.some((x, i) => !x && group.members[i].writable) };
    }),
  };
}
export async function pushPolicy(group: Group, id: string, actor: Actor) {
  const p = check(await supabaseAdmin.from("edu_policies").select("id, title").eq("id", id).eq("group_id", group.id).maybeSingle()) as { id: string; title: string } | null;
  if (!p) throw new HttpError(404, "Policy not found.");
  const done = new Set((check(await supabaseAdmin.from("edu_policy_adoptions").select("institution_id").eq("policy_id", p.id)) as { institution_id: string }[]).map((x) => x.institution_id));
  const rest = writable(group.members).filter((m) => !done.has(m.id));
  for (const m of rest) {
    check(await supabaseAdmin.from("edu_policy_adoptions").upsert({ policy_id: p.id, institution_id: m.id, adopted_on: today(), adopted_by: actor.profile }, { onConflict: "policy_id,institution_id" }).select("policy_id"));
    await audit(actor, m, group, "MANAGEMENT policy pushed", { policy: p.title });
    await tell(actor, m, group, `Group policy adopted: ${p.title}`);
  }
  return { applied: rest.map((m) => m.label) };
}

// ═════════════ certificate renewals ═════════════
const ASSIGNEES = ["InstitutionAdmin", "Principal", "VicePrincipal"];
async function document(group: Group, id: string) {
  const d = check(await supabaseAdmin.from("school_documents").select("id, institution_id, doc_type").eq("id", id).in("institution_id", group.members.map((m) => m.id)).maybeSingle()) as { id: string; institution_id: string; doc_type: string } | null;
  if (!d) throw new HttpError(404, "Certificate not found.");
  return { d, school: member(group, d.institution_id) };
}
async function staffOf(inst: string) {
  const p = check(await supabaseAdmin.from("user_profiles").select("id, first_name, last_name, roles:role_id!inner(name, display_name)").eq("institution_id", inst).eq("status", "active").in("roles.name", ASSIGNEES)) as unknown as { id: string; first_name: string; last_name: string; roles: { display_name: string } | { display_name: string }[] | null }[];
  return p.map((x) => ({ id: x.id, name: `${x.first_name} ${x.last_name}`.trim(), role: (Array.isArray(x.roles) ? x.roles[0] : x.roles)?.display_name ?? "" }));
}
export async function assignees(group: Group, id: string) {
  const { school } = await document(group, id);
  return { items: await staffOf(school.id) };
}
export async function assign(group: Group, id: string, input: unknown, actor: Actor) {
  const i = z.object({ assignee_id: z.string().uuid("Choose a person."), note: z.string().trim().max(200).default("") }).strict().parse(input);
  const { d, school } = await document(group, id);
  if (!school.writable) throw new HttpError(403, "This school's subscription has expired, so nothing can be changed.");
  const who = (await staffOf(school.id)).find((x) => x.id === i.assignee_id);
  if (!who) throw new HttpError(400, "Choose the School Admin, Principal or Vice Principal of that school.");
  check(await supabaseAdmin.from("edu_assignments").upsert({ document_id: d.id, group_id: group.id, institution_id: school.id, assignee_id: who.id, assignee_name: who.name, note: i.note, assigned_by: actor.profile, assigned_at: new Date().toISOString() }, { onConflict: "document_id" }).select("document_id"));
  await audit(actor, school, group, "MANAGEMENT certificate assigned", { certificate: d.doc_type, assignee: who.name, note: i.note });
  await tell(actor, school, group, `Renewal assigned: ${d.doc_type}${i.note ? ` — ${i.note}` : ""}`, who.name);
  return { ok: true, assignee: who.name };
}
