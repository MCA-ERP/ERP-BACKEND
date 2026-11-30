/**
 * What each management role may open and change. Pages are the portal's sidebar entries; the server checks both the
 * page and the change on every request, and narrows the schools to the role's scope. School roles (Principal, campus
 * head) are not here: they only ever see their own school, in their own portal.
 */
export type RoleKey = "chairman" | "ceo" | "cfo" | "academic" | "dean" | "trustee";
export type Scope = "group" | "schools" | "colleges" | "entity";
export const ROLE_KEYS = ["chairman", "ceo", "cfo", "academic", "dean", "trustee"] as const;

export const PAGES = [
  "dashboard/group-dashboard", "dashboard/school-calendar",
  "education-group/group-overview", "education-group/drill-down", "education-group/colleges", "education-group/group-finance", "education-group/policies-and-access", "education-group/consolidation", "education-group/capacity-planner", "education-group/operating-model",
  "branches/branches", "branches/branch-settings", "academics/academics", "finance/finance", "admissions/admissions", "staff/staff-payroll", "operations/operations", "reports/reports",
] as const;
export type Page = (typeof PAGES)[number];

export const WRITES = ["fee-rules", "policies", "certificates", "moves", "access", "entities", "intercompany", "projects", "contracts", "services", "matrix", "targets", "branch-config", "admissions", "compliance", "principal-leave"] as const;
export type Write = (typeof WRITES)[number];
/** Changes that reach only the schools the person can see. Every other change is about the whole group. */
export const SCHOOL_WRITES: Write[] = ["fee-rules", "policies", "certificates", "admissions", "compliance", "principal-leave"];

interface Role {
  label: string; modules: string; scope: Scope; scopes: Scope[];
  pages: readonly Page[]; writes: readonly Write[];
  /** The school modules whose figures the role sees; null: all of them. */
  data: string[] | null;
}
const HOME: Page[] = ["dashboard/group-dashboard", "dashboard/school-calendar"];
const ALWAYS = ["management_portal", "school_assistant"];

export const ROLES: Record<RoleKey, Role> = {
  chairman: { label: "Chairman", modules: "All modules, all reports", scope: "group", scopes: ["group"], pages: PAGES, writes: WRITES, data: null },
  ceo: { label: "Group CEO", modules: "All modules", scope: "group", scopes: ["group", "schools", "colleges"], pages: PAGES, writes: WRITES.filter((w) => w !== "access" && w !== "principal-leave"), data: null },
  cfo: { label: "Group CFO", modules: "Finance, fees, payroll, audits", scope: "group", scopes: ["group", "schools", "colleges"],
    pages: [...HOME, "education-group/group-overview", "education-group/group-finance", "education-group/policies-and-access", "education-group/consolidation", "education-group/capacity-planner", "education-group/operating-model", "finance/finance", "staff/staff-payroll", "reports/reports"],
    writes: ["fee-rules", "entities", "intercompany", "projects", "contracts", "services", "matrix", "targets", "compliance"], data: [...ALWAYS, "fees", "payroll", "hr_payroll"] },
  academic: { label: "Group academic director", modules: "Academics, exams, results, teachers", scope: "schools", scopes: ["group", "schools", "colleges"],
    pages: [...HOME, "education-group/group-overview", "education-group/drill-down", "education-group/colleges", "branches/branches", "academics/academics", "staff/staff-payroll", "reports/reports"],
    writes: ["certificates"], data: [...ALWAYS, "attendance", "exams", "academics", "admissions"] },
  dean: { label: "College dean", modules: "Academics, results, placements", scope: "colleges", scopes: ["colleges"],
    pages: [...HOME, "education-group/drill-down", "education-group/colleges", "academics/academics"], writes: ["certificates"], data: [...ALWAYS, "attendance", "exams", "academics"] },
  trustee: { label: "Trustee (read only)", modules: "Reports only", scope: "entity", scopes: ["entity", "group"],
    pages: [...HOME, "education-group/group-overview", "education-group/consolidation", "reports/reports"], writes: [], data: null },
};

export const SCOPE_LABEL: Record<Scope, string> = { group: "Whole group", schools: "All schools", colleges: "All colleges", entity: "Own legal entity" };

/** The schools a scope covers. A login limited to its legal entity, with none set, sees nothing. */
export function inScope<T extends { kind: "School" | "College"; entity_id: string | null }>(list: T[], scope: Scope, entity: string | null): T[] {
  if (scope === "group") return list;
  if (scope === "entity") return entity ? list.filter((m) => m.entity_id === entity) : [];
  return list.filter((m) => m.kind === (scope === "schools" ? "School" : "College"));
}
/** The page a link in the portal belongs to. */
export const pageOf = (href: string) => href.split("?")[0].split("/").slice(2, 4).join("/");
