import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The real management router and sign-in guard, over a small in-memory database that keeps every query it was asked,
 * so a test can check which schools each request touched.
 */
const h = vi.hoisted(() => {
  type Row = Record<string, unknown>;
  const state = {
    tables: {} as Record<string, Row[]>,
    queries: [] as { table: string; op: string; head?: boolean; filters: [string, string, unknown][]; values?: unknown }[],
    modules: {} as Record<string, { status: string; modules: string[] }>,
  };
  const at = (row: Row, col: string) => col.split(".").reduce<unknown>((v, k) => (v as Row | undefined)?.[k], row);
  const from = (table: string) => {
    const q = { table, op: "select", head: false, filters: [] as [string, string, unknown][], values: undefined as unknown };
    let head = false;
    const run = () => {
      state.queries.push(q);
      const all = (state.tables[table] ??= []);
      const match = all.filter((r) => q.filters.every(([kind, col, v]) => (kind === "eq" ? at(r, col) === v : kind === "in" ? (v as unknown[]).includes(at(r, col)) : kind === "neq" ? at(r, col) !== v : true)));
      if (q.op === "insert" || q.op === "upsert") { const added = ([] as Row[]).concat(q.values as Row[]); all.push(...added); return added; }
      if (q.op === "update") match.forEach((r) => Object.assign(r, q.values));
      if (q.op === "delete") state.tables[table] = all.filter((r) => !match.includes(r));
      return match;
    };
    const api: Record<string, unknown> = {};
    for (const k of ["eq", "in", "neq", "gte", "gt", "lte", "lt", "like", "not", "is", "ilike", "or"]) api[k] = (col: string, v: unknown) => { q.filters.push([k, col, v]); return api; };
    for (const k of ["order", "limit", "range"]) api[k] = () => api;
    api.select = (_c?: string, o?: { head?: boolean }) => { head = !!o?.head; q.head = head; return api; };
    for (const op of ["insert", "upsert", "update", "delete"]) api[op] = (v?: unknown) => { q.op = op; q.values = v; return api; };
    api.maybeSingle = api.single = async () => ({ data: run()[0] ?? null, error: null });
    api.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => { const r = run(); return Promise.resolve(head ? { data: null, count: r.length, error: null } : { data: r, count: r.length, error: null }).then(ok, bad); };
    return api;
  };
  return { state, db: { from, rpc: async () => ({ data: [], error: null }) } };
});

vi.mock("../../../db/client", () => ({ supabaseAdmin: h.db, supabasePublic: {} }));
vi.mock("../../lib/token-identity", () => ({ authCacheMs: () => 0, verifyAccessToken: async (token: string) => ({ ok: true, user: { id: token, email: `${token}@example.test` } }), tokenClaims: () => null, isVerified: () => true }));
vi.mock("../../lib/sessions", () => ({ checkSession: async () => "ok", sessionIdOf: () => null }));
vi.mock("../../lib/permissions", () => ({ getRolePermissions: async () => ["sis.student.view", "platform.schools.view"], getRoleModuleLimit: async () => null }));
vi.mock("../../lib/entitlements", () => ({ getEntitlements: async (id: string) => h.state.modules[id] ?? { status: "Active", modules: [] } }));
vi.mock("../../lib/maintenance", () => ({ maintenanceState: async () => ({ active: false }) }));

import express from "express";
import { authGuard } from "../../middleware/authGuard";
import { managementRouter } from "./management.routes";
import { eduGroupsRouter } from "../admin/edu-groups.routes";
import { invalidate } from "../../lib/cache-bus";
import { groupMayCall } from "../../lib/group-role";
import { requiredPermission } from "../admin/admin.access";
import { mayCreate } from "../school/staff-roles";
import { labelled, leftOut, pick, type Group } from "./access";
import { certStatus } from "./views.service";
import { split, templates } from "./govern.service";
import { portalLink } from "./management-assist";
import { apportion, growthOf } from "./planning.service";
import { standing } from "./branches.service";
import { offerStatus } from "./performance.service";
import { PAGES, ROLES, ROLE_KEYS, inScope, pageOf } from "./roles";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [A1, A2, B1, LONE, A_OFF] = [id(1), id(2), id(3), id(4), id(5)];
const [GA, GB] = [id(10), id(11)];
const [DOC_A, DOC_B, POL_A, POL_B, ADMIN_A, ADMIN_B] = [id(20), id(21), id(22), id(23), id(30), id(31)];
const [ENT_A1, ENT_A2, ENT_B, PROJ_B, MOVE_B, CON_B, SVC_B, INTER_B] = [id(50), id(51), id(52), id(53), id(54), id(55), id(56), id(57)];
const [OFFER_B, FILING_A, FILING_B, LEAVE_A, LEAVE_TEACHER, LEAVE_B] = [id(62), id(63), id(64), id(65), id(66), id(67)];
/** Names that belong to group B and must never reach group A. */
const SECRET = "Zeta";
const OTHERS = [B1, LONE, A_OFF];

function seed() {
  const school = (i: string, name: string) => ({ id: i, institution_id: i, name, code: name, branch: null, board: "CBSE", city: "Hyderabad", established_year: 2001, status: "Active", deleted_at: null });
  const link = (group_id: string, institution_id: string, name: string, kind = "School", legal_entity_id: string | null = null) => ({ group_id, institution_id, institution_name: name, kind, legal_entity_id, institutions: school(institution_id, name) });
  const group = (gid: string, name: string) => ({ id: gid, name, status: "Active", fee_cap_pct: 8, late_grace: null, late_per_day: null, late_max: null, sibling_pct: 10, staff_pct: null, instalment_dates: null });
  const login = (auth: string, profile: string, role: string, institution_id: string | null) => ({ id: profile, auth_user_id: auth, status: "active", must_change_password: false, institution_id, first_name: auth, last_name: "Test", roles: { name: role, display_name: role } });
  h.state.tables = {
    user_profiles: [
      login("chair-a", "pa", "GroupManagement", null), login("chair-b", "pb", "GroupManagement", null), login("orphan", "po", "GroupManagement", null), login("mixed", "pm", "GroupManagement", A1),
      login("school-admin", "p1", "InstitutionAdmin", A1), login("principal", "p2", "Principal", A1), login("old-chairman", "p3", "Chairman", A1), login("super", "p4", "SuperAdmin", null),
      { ...login("admin-a", ADMIN_A, "InstitutionAdmin", A1), roles: { name: "InstitutionAdmin", display_name: "School Admin" } }, { ...login("admin-b", ADMIN_B, "InstitutionAdmin", B1), roles: { name: "InstitutionAdmin", display_name: "School Admin" } },
    ],
    edu_group_members: [
      { profile_id: "pa", group_id: GA, title: "Chairman", edu_groups: group(GA, "Group A") },
      { profile_id: "pb", group_id: GB, title: "Chairman", edu_groups: group(GB, "Group B") },
      { profile_id: "pm", group_id: GA, title: "Trustee", edu_groups: group(GA, "Group A") },
    ],
    edu_group_schools: [link(GA, A1, "Alpha", "School", ENT_A1), link(GA, A2, "Beta", "College", ENT_A2), link(GA, A_OFF, "Closed"), link(GB, B1, "Gamma", "School", ENT_B)],
    calendar_events: [A1, A2, B1, LONE, A_OFF].map((s, n) => ({ id: id(40 + n), institution_id: s, title: `Event ${s.slice(-1)}`, event_date: "2026-11-10", end_date: null, kind: "Event", audience: "Everyone", note: null, published: true })),
    school_documents: [{ id: DOC_A, institution_id: A1, doc_type: "Fire NOC", status: "verified", expiry_date: "2027-01-01" }, { id: DOC_B, institution_id: B1, doc_type: "Fire NOC", status: "verified", expiry_date: "2027-01-01" }],
    edu_policies: [{ id: POL_A, group_id: GA, title: "Safety", note: "", issued_on: "2026-01-01" }, { id: POL_B, group_id: GB, title: "Other", note: "", issued_on: "2026-01-01" }],
    edu_legal_entities: [{ id: ENT_A1, group_id: GA, name: "Alpha Trust", kind: "Trust" }, { id: ENT_A2, group_id: GA, name: "Beta Society", kind: "Society" }, { id: ENT_B, group_id: GB, name: `${SECRET} Trust`, kind: "Trust" }],
    edu_projects: [{ id: PROJ_B, group_id: GB, title: `${SECRET} block`, institution_name: "", budget: 1, spent: 0, progress: 0, status: "At risk", loan_pct: 0, adds_seats: 0 }],
    edu_staff_moves: [{ id: MOVE_B, group_id: GB, staff_name: SECRET, role_title: "T", from_institution: B1, to_institution: LONE, status: "Requested" }],
    edu_contracts: [{ id: CON_B, group_id: GB, category: SECRET, vendor: SECRET, covers: "All institutions", value_year: 1, saving_pct: 1, valid_until: "2027-01-01" }],
    edu_shared_services: [{ id: SVC_B, group_id: GB, title: SECRET, yearly_cost: 1, yearly_saving: 0, basis: "Students" }],
    edu_intercompany: [{ id: INTER_B, group_id: GB, kind: "Loan", from_entity: ENT_B, to_entity: ENT_B, what: SECRET, from_amount: 1, to_amount: 1, on_date: "2026-05-01" }],
    stu_records: [{ id: id(58), institution_id: B1, kind: "transfer_campus", title: SECRET, record_date: "2026-10-01", status: "Pending" }],
    inv_suppliers: [],
    adm_offers: [{ id: OFFER_B, institution_id: B1, application_id: id(61), status: "Offered", accept_by: "2020-01-01", offered_on: "2019-12-01", category: "General", app: { code: SECRET, child: SECRET, class_sought: "1" } }],
    hr_compliance: [{ id: FILING_A, institution_id: A1, due_on: "2027-01-01", what: "TDS deposit", where_to: "", period: "", status: "Due" }, { id: FILING_B, institution_id: B1, due_on: "2027-01-01", what: SECRET, where_to: "", period: "", status: "Due" }],
    leave_requests: [
      { id: LEAVE_A, institution_id: A1, profile_id: "p2", leave_type: "Casual", from_date: "2026-12-10", to_date: "2026-12-11", days: 2, reason: "Family", status: "Pending", created_at: "2026-11-01", who: { first_name: "principal", last_name: "Test", roles: { name: "Principal" } } },
      { id: LEAVE_TEACHER, institution_id: A1, profile_id: "p9", leave_type: "Casual", from_date: "2026-12-10", to_date: "2026-12-10", days: 1, reason: "x", status: "Pending", created_at: "2026-11-01", who: { first_name: "t", last_name: "t", roles: { name: "Faculty" } } },
      { id: LEAVE_B, institution_id: B1, profile_id: "p8", leave_type: "Casual", from_date: "2026-12-10", to_date: "2026-12-10", days: 1, reason: SECRET, status: "Pending", created_at: "2026-11-01", who: { first_name: SECRET, last_name: "x", roles: { name: "Principal" } } },
    ],
  };
  h.state.queries = [];
  const on = { status: "Active", modules: ["management_portal"] };
  h.state.modules = { [A1]: on, [A2]: on, [B1]: on, [LONE]: on, [A_OFF]: { status: "Suspended", modules: ["management_portal"] } };
}

let server: Server;
let base = "";
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/management", managementRouter);
  app.use("/api/v1/admin/edu-groups", authGuard, eduGroupsRouter);
  for (const area of ["school", "sis", "principal", "academics", "institution", "admin"]) app.use(`/api/v1/${area}`, authGuard, (_req, res) => void res.json({ ok: true }));
  app.use((err: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => void res.status(err.status ?? 500).json({ error: err.message }));
  await new Promise<void>((done) => { server = app.listen(0, done); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});
afterAll(() => void server.close());
beforeEach(() => { seed(); invalidate("profile"); invalidate("management"); });

async function call(who: string, url: string, body?: unknown, method?: string) {
  const r = await fetch(base + url, { method: method ?? (body === undefined ? "GET" : "POST"), headers: { authorization: `Bearer ${who}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as Record<string, never> };
}
/** Every school id any query named. */
const touched = () => new Set(h.state.queries.flatMap((q) => q.filters.filter(([, col]) => col.endsWith("institution_id")).flatMap(([, , v]) => ([] as unknown[]).concat(v))));
const writes = () => h.state.queries.filter((q) => q.op !== "select");

const READS = ["/me", "/notifications", "/overview", "/comparison", "/calendar?from=2026-11-01&to=2026-11-30", "/group", "/compare", "/colleges", "/plans", "/finance", "/fee-rules", "/policies", "/staff-moves", "/access", "/consolidation", "/demand", "/projects", "/shared-services", "/contracts", "/approval-matrix", "/targets", "/branches", "/scorecard", "/transfers", "/branch-settings", "/academics", "/performance-finance", "/admissions", "/staff", "/operations",
  "/progress-cards", "/finance-live", "/fee-collection", "/outstanding", "/income-spending", "/funnel", "/student-strength", "/seat-matrix", "/seat-tracking", "/merit-list", "/staff-strength", "/payroll", "/hr-analytics", "/compliance", "/principal-leave", "/transport", "/hostel", "/library", "/store", "/safety", "/canteen", "/houses", "/reports"];

describe("one group never reads another", () => {
  it("answers every page from the member schools only", async () => {
    for (const url of READS) {
      seed(); invalidate("management");
      const r = await call("chair-a", `/management${url}`);
      expect(r.status, `${url} ${JSON.stringify(r.body)}`).toBe(200);
      for (const other of OTHERS) {
        expect(touched().has(other), `${url} queried a school outside the group`).toBe(false);
        expect(JSON.stringify(r.body), url).not.toContain(other);
      }
      expect(JSON.stringify(r.body), url).not.toMatch(/Gamma|Group B|Zeta/);
      expect(writes(), url).toEqual([]);
    }
  });

  it("shows each chairman their own schools", async () => {
    const a = await call("chair-a", "/management/branches");
    const b = await call("chair-b", "/management/branches");
    expect((a.body.items as { id: string }[]).map((x) => x.id)).toEqual([A1, A2]);
    expect((b.body.items as { id: string }[]).map((x) => x.id)).toEqual([B1]);
  });

  it("refuses a school id from outside the group, wherever one can be sent", async () => {
    for (const other of [B1, LONE, A_OFF, "not-an-id"]) {
      for (const url of [`/management/overview?school=${other}`, `/management/drill?school=${other}`]) {
        h.state.queries = [];
        expect((await call("chair-a", url)).status, url).toBe(403);
        if (other !== "not-an-id") expect(touched().has(other)).toBe(false);
      }
    }
    expect((await call("chair-a", `/management/overview?school=${A2}`)).status).toBe(200);
    expect((await call("chair-a", `/management/overview?school=${A1}&school=${B1}`)).status).toBe(403);
  });

  it("leaves out a member school whose plan lacks the module", async () => {
    h.state.modules[A2] = { status: "Active", modules: ["fees"] };
    const r = await call("chair-a", "/management/branches");
    expect((r.body.items as { id: string }[]).map((x) => x.id)).toEqual([A1]);
    expect((await call("chair-a", `/management/overview?school=${A2}`)).status).toBe(403);
  });

  it("closes when no member school has the module, the group is off, or the login has no group", async () => {
    expect((await call("orphan", "/management/me")).status).toBe(403);
    h.state.modules[A1] = h.state.modules[A2] = { status: "Active", modules: [] };
    expect((await call("chair-a", "/management/me")).status).toBe(403);
    (h.state.tables.edu_group_members[1].edu_groups as { status: string }).status = "Inactive";
    expect((await call("chair-b", "/management/me")).status).toBe(403);
  });
});

describe("changes reach member schools only, and are recorded", () => {
  it("cannot touch another group's certificate or policy", async () => {
    expect((await call("chair-a", `/management/certificates/${DOC_B}/people`)).status).toBe(404);
    expect((await call("chair-a", `/management/certificates/${DOC_B}/assign`, { assignee_id: ADMIN_B })).status).toBe(404);
    expect((await call("chair-a", `/management/policies/${POL_B}/push`, {})).status).toBe(404);
    expect(writes()).toEqual([]);
  });

  it("gives a certificate only to someone in that school", async () => {
    expect((await call("chair-a", `/management/certificates/${DOC_A}/assign`, { assignee_id: ADMIN_B })).status).toBe(400);
    expect(writes()).toEqual([]);
    expect((await call("chair-a", `/management/certificates/${DOC_A}/assign`, { assignee_id: ADMIN_A })).status).toBe(200);
    for (const w of writes()) expect((w.values as { institution_id: string }).institution_id).toBe(A1);
    expect(writes().map((w) => w.table).sort()).toEqual(["audit_logs", "edu_assignments", "hd_tickets"]);
  });

  it("pushes a policy to the members that have not adopted it, and logs each", async () => {
    const r = await call("chair-a", `/management/policies/${POL_A}/push`, {});
    expect(r.status).toBe(200);
    const logged = writes().filter((w) => w.table === "audit_logs").map((w) => (w.values as { institution_id: string }).institution_id);
    expect(logged.sort()).toEqual([A1, A2]);
    for (const w of writes()) expect([A1, A2]).toContain((w.values as { institution_id: string }).institution_id);
  });

  it("writes nothing to an expired school", async () => {
    h.state.modules[A1] = { status: "Expired", modules: ["management_portal"] };
    expect((await call("chair-a", `/management/certificates/${DOC_A}/assign`, { assignee_id: ADMIN_A })).status).toBe(403);
    await call("chair-a", `/management/policies/${POL_A}/push`, {});
    expect(writes().map((w) => (w.values as { institution_id: string }).institution_id)).not.toContain(A1);
  });

  it("applies a fee rule to member schools with fees only", async () => {
    h.state.modules[A1] = { status: "Active", modules: ["management_portal", "fees"] };
    const r = await call("chair-a", "/management/fee-rules/cap/apply", {});
    expect(r.status).toBe(200);
    expect(r.body.applied).toHaveLength(1);
    for (const w of writes()) expect((w.values as { institution_id: string }).institution_id).toBe(A1);
    expect((await call("chair-a", "/management/fee-rules/late/apply", {})).status).toBe(404);
    expect((await call("chair-a", "/management/fee-rules/drop/apply", {})).status).toBe(400);
  });
});

describe("who may open what", () => {
  it("keeps school users, the old Chairman role and Super Admin out of every group endpoint", async () => {
    for (const who of ["school-admin", "principal", "old-chairman", "super"]) {
      for (const url of READS) expect((await call(who, `/management${url}`)).status, `${who} ${url}`).toBe(403);
      expect((await call(who, `/management/policies/${POL_A}/push`, {})).status).toBe(403);
    }
    expect(writes()).toEqual([]);
  });

  it("keeps a management login out of every school and platform route", async () => {
    for (const area of ["school", "sis", "principal", "academics", "institution", "admin"]) expect((await call("chair-a", `/${area}/x`)).status, area).toBe(403);
    expect((await call("chair-a", "/admin/edu-groups")).status).toBe(403);
    expect(groupMayCall("/api/v1/management/me")).toBe(true);
    expect(groupMayCall("/api/v1/auth/me")).toBe(true);
    for (const url of ["/api/v1/school/x", "/api/v1/management-x", "/api/v1/sis/students?x=/api/v1/auth/", "/api/v1/authority"]) expect(groupMayCall(url), url).toBe(false);
  });

  it("refuses a management login that is linked to a school", async () => {
    expect((await call("mixed", "/management/me")).status).toBe(403);
  });

  it("lets only Super Admin set up groups, and never a school create a management login", async () => {
    for (const who of ["school-admin", "principal"]) expect((await call(who, "/admin/edu-groups")).status).toBe(403);
    expect(requiredPermission("GET", "/edu-groups")).toBeNull();
    for (const actor of ["InstitutionAdmin", "Principal", "HR"]) expect(mayCreate(actor, "GroupManagement", ["GroupManagement"])).toBe(false);
  });

  it("never takes the group or the school list from the request", () => {
    const dir = (f: string) => fs.readFileSync(path.join(__dirname, f), "utf8");
    const routes = dir("management.routes.ts");
    expect(routes).toContain("groupOf(me)");
    expect(routes).not.toMatch(/req\.(body|query|params)\.(group|group_id|institution_id)/);
    for (const f of ["facts.ts", "views.service.ts", "govern.service.ts", "planning.service.ts", "branches.service.ts", "performance.service.ts", "operations.service.ts", "reports.service.ts"]) expect(dir(f), f).not.toMatch(/from\("(student_health|health_screenings|medical_visits|counselling_\w+|student_profiles|first_aid|medication_\w+)"\)|aadhaar/i);
  });

  it("closes every new table to the public keys", () => {
    const sql = fs.readFileSync(path.join(__dirname, "../../../db/migrations/134_management_portal.sql"), "utf8");
    const tables = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS public\.(\w+)/g)].map((x) => x[1]);
    expect(tables).toHaveLength(8);
    const more = fs.readFileSync(path.join(__dirname, "../../../db/migrations/135_management_planning.sql"), "utf8");
    const added = [...more.matchAll(/CREATE TABLE IF NOT EXISTS public\.(\w+)/g)].map((x) => x[1]);
    expect(added).toHaveLength(8);
    for (const [text, list] of [[sql, tables], [more, added]] as const) {
      for (const t of list) expect(text).toMatch(new RegExp(`ALTER TABLE public\\.${t}\\s+ENABLE ROW LEVEL SECURITY`));
      expect(text).not.toContain("CREATE POLICY");
    }
  });

  it("offers the assistant only the portal's own pages", () => {
    const guide = "Branches (/management/branches/branches)";
    expect(portalLink("/management/branches/branches", guide)).toBe(true);
    expect(portalLink("/school", guide)).toBe(false);
  });
});

describe("the small rules", () => {
  it("names schools by branch within one institution and by institution across several", () => {
    const m = (institution: string, branch: string) => ({ institution, branch, name: institution });
    expect(labelled([m("Alpha", "North"), m("Alpha", "South")]).map((x) => x.label)).toEqual(["North", "South"]);
    expect(labelled([m("Alpha", "North"), m("Alpha", "South"), m("Beta", "")]).map((x) => x.label)).toEqual(["Alpha · North", "Alpha · South", "Beta"]);
  });
  it("says why a school is left out", () => {
    expect(leftOut("Active", false, ["management_portal"])).toBeNull();
    expect(leftOut("Expired", false, ["management_portal"])).toBeNull();
    expect(leftOut("Pending", false, ["management_portal"])).toMatch(/pending/);
    expect(leftOut("Active", false, [])).toMatch(/plan/);
  });
  it("picks one member or all", () => {
    const g = { members: [{ id: A1 }, { id: A2 }] } as unknown as Group;
    expect(pick(g)).toHaveLength(2);
    expect(pick(g, A2)).toEqual([{ id: A2 }]);
    expect(() => pick(g, B1)).toThrow(/not in your education group/);
  });
  it("dates a certificate", () => {
    expect(certStatus("2026-11-01", "2026-11-03")).toBe("Expired");
    expect(certStatus("2026-12-15", "2026-11-03")).toBe("Expiring");
    expect(certStatus("2027-01-31", "2026-11-03")).toBe("Renewal due");
    expect(certStatus("2028-03-31", "2026-11-03")).toBe("Valid");
    expect(certStatus(null)).toBe("Valid");
  });
  it("splits instalments to 100 and lists only the rules that were set", () => {
    for (const n of [1, 2, 3, 4]) expect(split(n).reduce((a, b) => a + b, 0)).toBe(100);
    expect(templates({ fee_cap_pct: 8, late_grace: 10, late_per_day: 50, late_max: 1500, sibling_pct: null, staff_pct: 50, instalment_dates: ["10 Apr", "10 Oct"] }).map((t) => t.key)).toEqual(["cap", "late", "staff", "instalments"]);
  });
});

const move = (from: string, to: string) => ({ staff_name: "A Teacher", role_title: "TGT", from, to, move_type: "Permanent transfer", from_date: "2026-12-01" });
const project = (institution_name: string) => ({ title: "New block", institution_name, budget: 100, spent: 0, progress: 0, milestone: "", milestone_on: null, status: "At risk", loan_pct: 30, adds_seats: 40, ready_year: 2028 });
const matrix = { rows: ["upto50k", "upto5l", "upto50l", "above50l", "capital", "concession"].map((key) => ({ key, first: "Principal", final: "Group CEO" })) };
const contract = { category: "Uniforms", vendor: "Shop", covers: "All institutions", value_year: 10, saving_pct: 5, valid_until: "2027-03-31" };
/** Gives chair-a another role, as Super Admin would. */
const asRole = (role_key: string, legal_entity_id: string | null = null) => Object.assign(h.state.tables.edu_group_members[0], { role_key, legal_entity_id });
const schoolsNamed = () => writes().map((w) => (w.values as { institution_id?: string | null } | undefined)?.institution_id).filter((x) => x !== undefined && x !== null);

describe("the group's own records stay inside the group", () => {
  it("cannot change or remove another group's records", async () => {
    for (const [url, method] of [
      [`/projects/${PROJ_B}`, "DELETE"], [`/contracts/${CON_B}`, "DELETE"], [`/shared-services/${SVC_B}`, "DELETE"], [`/intercompany/${INTER_B}`, "DELETE"],
      [`/projects/${PROJ_B}/recovery`, "POST"], [`/contracts/${CON_B}/renew`, "POST"], [`/staff-moves/${MOVE_B}/approve`, "POST"],
    ] as const) expect((await call("chair-a", `/management${url}`, {}, method)).status, url).toBe(404);
    expect((await call("chair-a", "/management/projects", { id: PROJ_B, ...project("") })).status).toBe(404);
    expect((await call("chair-a", `/management/entities/${ENT_B}`, { pan: "", reg_valid_to: null, audit_year: "", audit_status: null, audit_due: null, spent_pct: null })).status).toBe(404);
    expect(writes()).toEqual([]);
  });

  it("refuses a school, institution or legal entity from outside the group", async () => {
    for (const other of OTHERS) {
      expect((await call("chair-a", "/management/staff-moves", move(A1, other))).status).toBe(403);
      expect((await call("chair-a", "/management/staff-moves", move(other, A1))).status).toBe(403);
    }
    expect((await call("chair-a", "/management/projects", project("Gamma"))).status).toBe(403);
    expect((await call("chair-a", "/management/targets", { institution_name: "Gamma", students: 1, fees_pct: null, result_pct: null, surplus_pct: null })).status).toBe(403);
    expect((await call("chair-a", "/management/intercompany", { kind: "Loan", from_entity: ENT_A1, to_entity: ENT_B, what: "Loan", from_amount: 1, to_amount: 1, on_date: "2026-05-01" })).status).toBe(403);
    expect(writes()).toEqual([]);
  });

  it("tells and writes to member schools only", async () => {
    expect((await call("chair-a", "/management/staff-moves", move(A1, A2))).status).toBe(200);
    expect((await call("chair-a", "/management/approval-matrix", matrix)).status).toBe(200);
    h.state.modules[A1] = { status: "Active", modules: ["management_portal", "inventory"] };
    const added = await call("chair-a", "/management/contracts", contract);
    expect(added.body.suppliers_added).toHaveLength(1);
    expect((await call("chair-a", "/management/branch-settings", { share_timetable: true })).status).toBe(200);
    expect(schoolsNamed().length).toBeGreaterThan(8);
    for (const school of schoolsNamed()) expect([A1, A2]).toContain(school);
    for (const w of writes().filter((x) => x.table.startsWith("edu_"))) for (const row of ([] as unknown[]).concat(w.values ?? [])) { const g = (row as { group_id?: string }).group_id; if (g) expect(g).toBe(GA); }
  });
});

describe("what each management role may see and change", () => {
  it("opens only the role's pages", async () => {
    asRole("dean");
    for (const url of ["/finance", "/consolidation", "/performance-finance", "/access", "/projects", "/operations"]) expect((await call("chair-a", `/management${url}`)).status, url).toBe(403);
    for (const url of ["/me", "/colleges", "/academics", "/compare"]) expect((await call("chair-a", `/management${url}`)).status, url).toBe(200);
  });

  it("narrows the schools to the role's reach, and follows a change at once", async () => {
    asRole("dean"); // colleges only
    expect(((await call("chair-a", "/management/me")).body.branches as { id: string }[]).map((x) => x.id)).toEqual([A2]);
    expect((await call("chair-a", `/management/academics?school=${A1}`)).status).toBe(403);
    asRole("trustee", ENT_A1); invalidate("management");
    expect(((await call("chair-a", "/management/me")).body.branches as { id: string }[]).map((x) => x.id)).toEqual([A1]);
    asRole("trustee", null);
    expect((await call("chair-a", "/management/me")).status).toBe(403);
    asRole("ceo");
    h.state.tables.edu_role_scopes = [{ group_id: GA, role_key: "ceo", scope: "schools" }];
    expect(((await call("chair-a", "/management/me")).body.branches as { id: string }[]).map((x) => x.id)).toEqual([A1]);
    // a reach the role does not offer is ignored
    h.state.tables.edu_role_scopes = [{ group_id: GA, role_key: "dean", scope: "group" }]; asRole("dean");
    expect(((await call("chair-a", "/management/me")).body.branches as unknown[]).length).toBe(1);
  });

  it("hides the figures a role may not see", async () => {
    h.state.modules[A1] = h.state.modules[A2] = { status: "Active", modules: ["management_portal", "fees", "admissions", "attendance"] };
    asRole("academic");
    h.state.tables.edu_role_scopes = [{ group_id: GA, role_key: "academic", scope: "group" }];
    const o = await call("chair-a", "/management/overview");
    expect(o.status).toBe(200);
    expect((o.body.tiles as { fees: unknown; surplus: unknown }).fees).toBeNull();
    expect(h.state.queries.some((q) => q.table.startsWith("fee_"))).toBe(false);
  });

  it("lets only the Chairman change access, and a trustee change nothing", async () => {
    for (const role of ["ceo", "cfo", "academic", "dean"]) { asRole(role); expect((await call("chair-a", "/management/access", { role: "ceo", scope: "group" })).status, role).toBe(403); }
    asRole("trustee", ENT_A1);
    for (const url of ["/projects", "/contracts", "/approval-matrix", "/staff-moves", "/branch-settings", `/policies/${POL_A}/push`, "/fee-rules/cap/apply"]) expect((await call("chair-a", `/management${url}`, {})).status, url).toBe(403);
    asRole("academic");
    expect((await call("chair-a", "/management/contracts", contract)).status).toBe(403);
    expect(writes()).toEqual([]);
    asRole("chairman");
    expect((await call("chair-a", "/management/access", { role: "ceo", scope: "colleges" })).status).toBe(200);
    expect((await call("chair-a", "/management/access", { role: "chairman", scope: "schools" })).status).toBe(400);
    expect((await call("chair-a", "/management/access", { role: "principal", scope: "group" })).status).toBe(400);
  });

  it("keeps changes about the whole group to a login that sees the whole group", async () => {
    asRole("cfo");
    h.state.tables.edu_role_scopes = [{ group_id: GA, role_key: "cfo", scope: "schools" }];
    expect((await call("chair-a", "/management/approval-matrix", matrix)).status).toBe(403);
    expect(writes()).toEqual([]);
    h.state.tables.edu_role_scopes = [];
    expect((await call("chair-a", "/management/approval-matrix", matrix)).status).toBe(200);
  });

  it("gives every role only pages that exist", () => {
    for (const k of ROLE_KEYS) { for (const page of ROLES[k].pages) expect(PAGES).toContain(page); expect(ROLES[k].scopes).toContain(ROLES[k].scope); }
    expect(ROLES.chairman.scopes).toEqual(["group"]);
    expect(pageOf("/management/finance/finance?tab=x")).toBe("finance/finance");
    expect(inScope([{ kind: "College" as const, entity_id: "a" }], "schools", null)).toEqual([]);
  });
});

describe("the planning sums", () => {
  it("splits a cost into whole rupees that add up", () => {
    expect(apportion(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(apportion(100, [3, 0, 1])).toEqual([75, null, 25]);
    expect(apportion(100, [0, 0])).toEqual([null, null]);
  });
  it("projects growth only when there is history", () => {
    expect(growthOf([100])).toBeNull();
    expect(growthOf([0, 50])).toBeNull();
    expect(growthOf([100, 110, 121])).toBeCloseTo(0.1);
    expect(growthOf([1, 100, 110, 121, 133.1])).toBeCloseTo(0.1);
  });
  it("reads a scorecard", () => {
    expect(standing([true, true, true])).toBe("Ahead");
    expect(standing([false, true, true])).toBe("On track");
    expect(standing([false, false, true])).toBe("Behind");
    expect(standing([false])).toBe("Behind");
    expect(standing([null, null])).toBeNull();
  });
});

describe("the school pages and their changes", () => {
  const everything = { status: "Active", modules: ["management_portal", "attendance", "fees", "exams", "academics", "admissions", "hr_payroll", "payroll", "transport", "hostel", "library", "inventory", "cafeteria", "house_points", "visitors"] };

  it("reads only member schools with every module on", async () => {
    for (const url of ["/progress-cards", "/funnel", "/student-strength", "/seat-matrix", "/seat-tracking", "/merit-list", "/staff-strength", "/payroll", "/hr-analytics", "/compliance", "/principal-leave", "/transport", "/library", "/store", "/safety", "/canteen", "/houses", "/reports"]) {
      seed(); invalidate("management"); h.state.modules[A1] = h.state.modules[A2] = everything;
      const r = await call("chair-a", `/management${url}`);
      expect(r.status, `${url} ${JSON.stringify(r.body)}`).toBe(200);
      for (const other of OTHERS) expect(touched().has(other), `${url} queried a school outside the group`).toBe(false);
      expect(JSON.stringify(r.body), url).not.toContain(SECRET);
      expect(writes(), url).toEqual([]);
    }
    for (const url of ["/fee-collection", "/income-spending", "/progress-cards", "/payroll"]) expect((await call("chair-a", `/management${url}?school=${B1}`)).status, url).toBe(403);
    expect((await call("chair-a", `/management/merit-list?school=${B1}`)).status).not.toBe(200);
  });

  it("counts health records without ever reading one", async () => {
    seed(); invalidate("management"); h.state.modules[A1] = h.state.modules[A2] = { status: "Active", modules: ["management_portal", "health_welfare", "visitors"] };
    h.state.tables.medical_visits = [{ institution_id: A1, status: "In clinic", student_id: SECRET, complaint: SECRET }];
    const r = await call("chair-a", "/management/safety");
    expect(r.status).toBe(200);
    expect(r.body.sick).toBe(1);
    expect(JSON.stringify(r.body)).not.toContain(SECRET);
    const health = h.state.queries.filter((q) => q.table === "medical_visits" || q.table === "student_vaccines");
    expect(health.length).toBeGreaterThan(0);
    expect(health.every((q) => q.head)).toBe(true);
  });

  it("cannot change another school's offer, filing or leave", async () => {
    h.state.modules[A1] = h.state.modules[A2] = everything;
    expect((await call("chair-a", `/management/offers/${OFFER_B}`, { action: "remind" })).status).toBe(404);
    expect((await call("chair-a", "/management/offers/release", { school: B1 })).status).toBe(403);
    expect((await call("chair-a", "/management/merit-list/publish", { school: B1, programme: "Class 1" })).status).toBe(403);
    expect((await call("chair-a", `/management/compliance/${FILING_B}/filed`, { proof: "CH-1" })).status).toBe(404);
    expect((await call("chair-a", `/management/principal-leave/${LEAVE_B}`, { action: "approve" })).status).toBe(404);
    expect(writes()).toEqual([]);
  });

  it("decides only a Principal's leave, once, and records it", async () => {
    expect((await call("chair-a", `/management/principal-leave/${LEAVE_TEACHER}`, { action: "approve" })).status).toBe(404);
    expect(writes()).toEqual([]);
    expect((await call("chair-a", `/management/principal-leave/${LEAVE_A}`, { action: "approve" })).status).toBe(200);
    expect(writes().map((w) => w.table).sort()).toEqual(["audit_logs", "hd_tickets", "leave_requests"]);
    expect((await call("chair-a", `/management/principal-leave/${LEAVE_A}`, { action: "reject" })).status).toBe(409);
  });

  it("marks a member school's filing with its proof", async () => {
    h.state.modules[A1] = everything;
    expect((await call("chair-a", `/management/compliance/${FILING_A}/filed`, { proof: "CH-123" })).status).toBe(200);
    expect(h.state.tables.hr_compliance[0].status).toBe("Filed");
    expect(h.state.tables.hr_compliance[1].status).toBe("Due");
  });

  it("keeps each change to the roles that may make it", async () => {
    h.state.modules[A1] = h.state.modules[A2] = everything;
    for (const role of ["ceo", "cfo", "academic", "dean"]) { asRole(role); expect((await call("chair-a", `/management/principal-leave/${LEAVE_A}`, { action: "approve" })).status, role).toBe(403); }
    for (const role of ["cfo", "academic", "dean"]) { asRole(role); expect((await call("chair-a", "/management/offers/release", {})).status, role).toBe(403); }
    asRole("academic"); expect((await call("chair-a", `/management/compliance/${FILING_A}/filed`, { proof: "CH-1" })).status).toBe(403);
    asRole("trustee", ENT_A1); expect((await call("chair-a", "/management/transport")).status).toBe(403);
    expect(writes()).toEqual([]);
  });

  it("reads an offer past its date as expired", () => {
    expect(offerStatus("Offered", "2026-11-01", "2026-11-03")).toBe("Expired");
    expect(offerStatus("Offered", "2026-11-03", "2026-11-03")).toBe("Offered");
    expect(offerStatus("Accepted", "2026-11-01", "2026-11-03")).toBe("Accepted");
  });
});
