import type { NextFunction, Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError, sendError } from "../../lib/http-error";
import { directory } from "./hr.service";

/**
 * Role categories (Staff Management > Roles & Permissions). A category names the pages its people may view and the pages
 * they may change, and who is in it: named staff, plus everyone with one of its designations. A category only narrows
 * what a person's system role already allows; it never gives more. The School Admin is never narrowed.
 */
const KEY = "role_categories";
// "module/section" is a School portal page; "gate:module/section" a page of another staff portal
const PAGE = z.string().regex(/^((gate|library|accounts|hr|teacher|transport|principal|admissions):)?[a-z0-9-]{2,40}\/[a-z0-9-]{2,60}$/);
export interface Category { id: string; name: string; designations: string[]; view: string[]; edit: string[]; staff: string[] }
export interface LogLine { at: string; by: string; text: string }
interface Store { items: Category[]; log: LogLine[] }

async function load(inst: string): Promise<Store> {
  const r = check(await supabaseAdmin.from("school_settings").select("value").eq("institution_id", inst).eq("key", KEY).maybeSingle()) as { value: Partial<Store> } | null;
  return { items: r?.value.items ?? [], log: r?.value.log ?? [] };
}
async function save(inst: string, s: Store, by: string, text: string) {
  const value = { items: s.items, log: [{ at: new Date().toISOString(), by, text }, ...s.log].slice(0, 200) };
  check(await supabaseAdmin.from("school_settings").upsert({ institution_id: inst, key: KEY, value, updated_at: new Date().toISOString() }, { onConflict: "institution_id,key" }).select("key"));
}

/** The categories a person is in: named in them, or holding one of their designations. */
export const categoriesOf = (items: Category[], person: { id: string; designation: string }) =>
  items.filter((c) => c.staff.includes(person.id) || (!!person.designation && c.designations.some((d) => d.toLowerCase() === person.designation.toLowerCase())));
/** What those categories add up to. */
export const permissionsOf = (mine: Category[]) => ({ view: [...new Set(mine.flatMap((c) => [...c.view, ...c.edit]))], edit: [...new Set(mine.flatMap((c) => c.edit))] });

/** The portal each person signs in to, by their login role ("" is the School portal). */
async function portals(inst: string) {
  const rows = check(await supabaseAdmin.from("user_profiles").select("id, roles:role_id(name)").eq("institution_id", inst).limit(5000)) as unknown as { id: string; roles: { name: string } | { name: string }[] | null }[];
  return new Map(rows.map((x) => [x.id, ROLE_PORTAL[(Array.isArray(x.roles) ? x.roles[0] : x.roles)?.name ?? ""] ?? ""]));
}
export async function list(inst: string) {
  const [s, dir, des, at] = await Promise.all([load(inst), directory(inst), supabaseAdmin.from("hr_designations").select("name").eq("institution_id", inst).order("name"), portals(inst)]);
  const person = (p: { id: string; name: string; designation: string }) => ({ id: p.id, name: p.name, designation: p.designation, portal: at.get(p.id) ?? "" });
  const names = ((des.error ? [] : des.data ?? []) as { name: string }[]).map((x) => x.name);
  return {
    items: s.items.map((c) => {
      const named = new Set(c.staff);
      const byDesignation = dir.items.filter((p) => !named.has(p.id) && c.designations.some((d) => d.toLowerCase() === p.designation.toLowerCase()));
      return { ...c, people: [...dir.items.filter((p) => named.has(p.id)).map((p) => ({ ...person(p), by_designation: false })), ...byDesignation.map((p) => ({ ...person(p), by_designation: true }))] };
    }),
    designations: [...new Set([...names, ...dir.items.map((p) => p.designation).filter(Boolean)])].sort((a, b) => a.localeCompare(b)),
    // the School Admin is never narrowed, so they are not offered
    staff: dir.items.filter((p) => p.role !== "School Admin").map(person),
    log: s.log,
  };
}
const body = z.object({ name: z.string().trim().min(2, "Enter the category name.").max(60), designations: z.array(z.string().trim().min(1).max(100)).max(100).default([]), view: z.array(PAGE).max(1500), edit: z.array(PAGE).max(1500), staff: z.array(z.string().uuid()).max(500).optional() }).strict();
function clean(input: unknown, others: Category[]) {
  const i = body.parse(input);
  if (others.some((c) => c.name.toLowerCase() === i.name.toLowerCase())) throw new HttpError(409, "A category with that name exists.");
  if (!i.view.length && !i.edit.length) throw new HttpError(400, "Choose at least one page they can view.");
  // whatever can be changed can be seen
  return { ...i, view: [...new Set([...i.view, ...i.edit])], edit: [...new Set(i.edit)] };
}
/** The named staff of a category: all from this school, and nobody puts themselves in. */
async function named(inst: string, me: string, next: string[], had: string[]) {
  const added = next.filter((x) => !had.includes(x));
  if (added.includes(me)) throw new HttpError(403, "Someone else has to put you in a category.");
  if (added.length) { const people = new Set((await directory(inst)).items.map((p) => p.id)); if (added.some((x) => !people.has(x))) throw new HttpError(404, "Staff member not found."); }
  return [...new Set(next)];
}
export async function create(inst: string, by: string, me: string, input: unknown) {
  const s = await load(inst);
  if (s.items.length >= 100) throw new HttpError(409, "A school can have up to 100 categories.");
  const i = clean(input, s.items);
  const c: Category = { id: randomUUID(), ...i, staff: await named(inst, me, i.staff ?? [], []) };
  await save(inst, { ...s, items: [...s.items, c] }, by, `Created the category ${c.name}`);
  return { id: c.id };
}
function pick(s: Store, id: string) { const c = s.items.find((x) => x.id === id); if (!c) throw new HttpError(404, "Category not found."); return c; }
export async function update(inst: string, by: string, me: string, id: string, input: unknown) {
  const s = await load(inst); const c = pick(s, id);
  const i = clean(input, s.items.filter((x) => x.id !== id));
  const next: Category = { ...c, ...i, staff: i.staff ? await named(inst, me, i.staff, c.staff) : c.staff };
  await save(inst, { ...s, items: s.items.map((x) => (x.id === id ? next : x)) }, by, `Changed the category ${next.name} (${next.view.length} to view, ${next.edit.length} to edit)`);
  return { ok: true };
}
export async function remove(inst: string, by: string, id: string) {
  const s = await load(inst); const c = pick(s, id);
  await save(inst, { ...s, items: s.items.filter((x) => x.id !== id) }, by, `Deleted the category ${c.name}`);
  return { ok: true };
}
export async function setStaff(inst: string, by: string, me: string, id: string, input: unknown) {
  const i = z.object({ add: z.array(z.string().uuid()).max(500).default([]), remove: z.array(z.string().uuid()).max(500).default([]) }).strict().parse(input);
  const [s, dir] = await Promise.all([load(inst), directory(inst)]); const c = pick(s, id);
  const people = new Map(dir.items.map((p) => [p.id, p]));
  for (const x of i.add) { const p = people.get(x); if (!p) throw new HttpError(404, "Staff member not found."); if (x === me) throw new HttpError(403, "Someone else has to put you in a category."); }
  const staff = [...new Set([...c.staff.filter((x) => !i.remove.includes(x)), ...i.add])];
  const said = [i.add.length ? `added ${i.add.map((x) => people.get(x)!.name).join(", ")}` : "", i.remove.length ? `removed ${i.remove.map((x) => people.get(x)?.name ?? "a former staff member").join(", ")}` : ""].filter(Boolean).join("; ");
  await save(inst, { ...s, items: s.items.map((x) => (x.id === id ? { ...x, staff } : x)) }, by, `${c.name}: ${said || "no change"}`);
  return { ok: true };
}

/** The pages of the signed-in person's categories; null when they are in none, or are the School Admin. */
export async function mine(inst: string, profile: string | undefined, role: string | undefined) {
  if (!profile || role === "InstitutionAdmin" || role === "SuperAdmin") return null;
  const s = await load(inst);
  if (!s.items.length) return null;
  const who = check(await supabaseAdmin.from("user_profiles").select("designation").eq("id", profile).eq("institution_id", inst).maybeSingle()) as { designation: string | null } | null;
  const own = categoriesOf(s.items, { id: profile, designation: who?.designation ?? "" });
  return own.length ? permissionsOf(own) : null;
}

/** Which sidebar module a School Admin API path changes. Paths not listed (own leave, help desk, assistant) stay open. */
export const PATH_MODULE: Record<string, string> = Object.fromEntries(Object.entries({
  hr: "hr staff", payroll: "pay advances claims claim-rules", inventory: "inv item", communication: "comm", hostel: "hostel", transport: "tr", library: "lib", "front-office": "front-office", health: "health", certificates: "cert certificates", activities: "act", visitors: "visitors",
  attendance: "attendance att-settings geo geo-settings", timetable: "timetable periods substitution slots conflicts", examinations: "exams exam-types papers marks marks-settings results date-sheet hall-tickets seating report-card report-cards questions", lms: "lms homework assignments submissions materials lesson-plans",
  fees: "fees", students: "students-mgmt", parents: "parents-mgmt", academics: "academic-years academic-rules grades sections subjects classes curriculum boards teacher-subjects", settings: "settings2 settings-group settings-board settings-campuses campuses calendar-settings website",
}).flatMap(([module, paths]) => paths.split(" ").map((p) => [p, module])));

/** The staff portal each login role works in; every other staff role works in the School portal. */
export const ROLE_PORTAL: Record<string, string> = { FrontOfficeSecurity: "gate", Librarian: "library", Accountant: "accounts", HR: "hr", Faculty: "teacher", ClassTeacher: "teacher", HOD: "teacher", TransportManager: "transport", Principal: "principal", AdmissionsHead: "admissions" };
const table = (spec: Record<string, string>) => Object.fromEntries(Object.entries(spec).map(([path, modules]) => [path, modules.split(" ")]));
/** Each portal's own API: the first part of the path, and the sidebar modules whose Edit tick allows it. "issues/*" is a
 *  path under /issues. A change that is not listed is refused for a person narrowed in that portal. */
export const PORTAL_PATHS: Record<string, Record<string, string[]>> = {
  gate: table({ visitors: "visitors", "watch-list": "visitors", passes: "passes", "pickup-requests": "passes", movement: "movement", alerts: "emergency", records: "emergency", settings: "dashboard" }),
  library: table({ categories: "categories", books: "books", copies: "books", members: "members", issues: "issue", "issues/*": "returns issue", reminders: "returns", fines: "fines", rules: "fines", "exit-clearance": "dashboard" }),
  accounts: table({ "admission-fees": "fee-collection", "alert-rules": "dashboard", "concession-types": "concessions", "exit-clearance": "dashboard", gl: "accounting", hiring: "dashboard", insights: "dashboard", invoices: "invoices", "parent-pay": "parent-payment", pay: "dashboard", "revenue-budget": "budgets", vendors: "expenses" }),
  hr: table({ verification: "records" }),
  teacher: table({ attendance: "attendance", "gate-passes": "attendance", assignments: "assignments", homework: "homework", "lesson-plans": "subjects", syllabus: "subjects", materials: "study-materials", online: "online-learning", exams: "examinations", competitive: "examinations", messages: "communication", ptm: "communication", gallery: "communication", chat: "communication", notices: "communication", surveys: "communication", diary: "school-diary", substitutions: "timetable", "house-points": "classes", "id-cards": "classes", "event-duties": "dashboard", reports: "reports" }),
  transport: table({ vehicles: "vehicles", documents: "vehicles", crew: "crew", "crew-documents": "crew", routes: "routes", planner: "routes", timings: "timings", students: "allocation", requests: "allocation", "app-requests": "allocation", assignments: "assignment", trips: "tracking", sos: "tracking", "parent-updates": "parents", "parent-sharing": "parents", fees: "fees", "exit-clearance": "dashboard", settings: "dashboard" }),
  principal: table({ approvals: "approvals", attendance: "attendance", concerns: "communication", students: "students", settings: "settings" }),
  admissions: table({ enquiries: "enquiries", family: "enquiries", leads: "leads", applications: "applications online-application", "eligibility-rules": "applications", verification: "verification", selection: "test-interview approval", "waitlisted-rejected": "approval", "fee-plans": "fee-assignment", confirmations: "confirmation", "portal-accounts": "portal-accounts" }),
};
/** The School Admin routes a portal also calls, by School module. */
export const PORTAL_SCHOOL: Record<string, Record<string, string[]>> = {
  gate: table({ visitors: "visitors passes", "front-office": "visitors" }),
  library: table({ library: "categories books members issue returns fines" }),
  accounts: table({ fees: "fee-categories fee-structures fee-assignment concessions installment-dues fee-collection fines receipts-ledger expenses accounting budgets", payroll: "dashboard" }),
  hr: table({ hr: "employees organisation leave recruitment records", payroll: "payroll payroll-approval payslips organisation settings", attendance: "attendance" }),
  teacher: table({ attendance: "attendance", examinations: "examinations", lms: "homework assignments", students: "classes", communication: "communication" }),
  transport: table({ transport: "vehicles crew routes timings allocation assignment tracking fees" }),
  principal: table({ academics: "academics", students: "students", attendance: "attendance", examinations: "examinations", "front-office": "admission", hr: "hr", fees: "fees", communication: "communication", activities: "activities" }),
  admissions: table({ "front-office": "enquiries leads", students: "registration class-allocation", fees: "fee-assignment" }),
};
/** Everyone keeps their own work: leave, claims, pay, help, notices read and the assistant. */
const OWN = new Set(["me", "help", "claims", "notifications", "assist", "profile", "leave", "checkin", "appraisal", "feedback", "calendar", "payslips"]);
// on the School routes "claims" and the like are other people's records waiting for approval, so only these are one's own
const OWN_SCHOOL = new Set(["me", "help", "assist", "profile", "my-menu"]);

/** A person's pages in one portal ("" is the School portal); null when their categories name none there, which leaves it as it was. */
export function pagesIn(p: { view: string[]; edit: string[] } | null, portal: string) {
  if (!p) return null;
  const here = (list: string[]) => list.filter((x) => (portal ? x.startsWith(`${portal}:`) : !x.includes(":"))).map((x) => (portal ? x.slice(portal.length + 1) : x));
  const view = here(p.view);
  return view.length ? { view, edit: here(p.edit) } : null;
}
const canEdit = (edit: string[], modules: string[]) => edit.some((p) => modules.includes(p.split("/")[0]!));
/**
 * Whether a change is allowed. `router` is the API the request reached ("school" or a portal), `portal` the one the
 * person works in. Pages ticked for their own portal decide there and on the School routes it calls; otherwise School
 * portal ticks decide on the School routes, as before.
 */
export function allows(p: { view: string[]; edit: string[] }, router: string, portal: string | undefined, path: string) {
  const [, first = "", ...rest] = path.split("/");
  if ((router === "school" ? OWN_SCHOOL : OWN).has(first)) return true;
  const own = portal ? pagesIn(p, portal) : null;
  if (router === "school") {
    const module = PATH_MODULE[first];
    if (!module) return true;
    if (own) return canEdit(own.edit, PORTAL_SCHOOL[portal!]?.[module] ?? []);
    const school = pagesIn(p, "");
    return !school || school.edit.some((x) => x.startsWith(`${module}/`));
  }
  if (!own) return true;
  const map = PORTAL_PATHS[router] ?? {};
  return canEdit(own.edit, (rest.some(Boolean) ? map[`${first}/*`] : undefined) ?? map[first] ?? []);
}
/** Refuses a change the person's role categories don't let them make. Put it on the School router and each portal router. */
export const categoryGate = (router: string) => async (req: Request, res: Response, next: NextFunction) => {
  const u = req.user;
  if (!u || ["GET", "HEAD", "OPTIONS"].includes(req.method) || !u.institutionId) return next();
  try {
    const p = await mine(u.institutionId, u.profileId, u.role);
    if (!p || allows(p, router, ROLE_PORTAL[u.role], req.path)) return next();
    res.status(403).json({ error: "Your role category lets you view this but not change it.", code: "ROLE_CATEGORY" });
  } catch (err) {
    sendError(res, err, "Could not check your permissions.");
  }
};
