import { plans } from "./plans.service";
import express, { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { authGuard } from "../../middleware/authGuard";
import { GROUP_ROLE } from "../../lib/group-role";
import { clientIp } from "../admin/security.service";
import { transcribe as transcribeAudio } from "../admin/assist.service";
import { HttpError, sendError } from "../../lib/http-error";
import { invalidate } from "../../lib/cache-bus";
import { groupOf, type Group } from "./access";
import { SCHOOL_WRITES, type Page, type Write } from "./roles";
import * as v from "./views.service";
import * as g from "./govern.service";
import * as p from "./planning.service";
import * as b from "./branches.service";
import * as f from "./performance.service";
import * as o from "./operations.service";
import { reports } from "./reports.service";
import * as support from "../admin/support.service";
import { activeCategories } from "../admin/support-mgmt.service";
import { managementChat } from "./management-assist";

/**
 * The School Management portal: the view across the schools of one education group. Only a management login gets in (not
 * even a Super Administrator, who has no group). Every handler works on the group read from the signed-in person's
 * membership, opens only the pages of their role, and changes only what their role may change.
 */
export const managementRouter = Router();

managementRouter.use(authGuard);
managementRouter.use((req: Request, res: Response, next: NextFunction) => {
  if (req.user?.role === GROUP_ROLE) return next();
  res.status(403).json({ error: "Forbidden. The Management portal is for education group management.", currentRole: req.user?.role });
});

interface Ctx { group: Group; me: string; req: Request }
const run = (allow: (group: Group) => boolean, change: boolean, fn: (c: Ctx) => unknown) => async (req: Request, res: Response) => {
  try {
    const me = req.user?.profileId;
    if (!me) throw new HttpError(401, "Sign in again.");
    // read afresh on every request: removing a school, a member or a reach takes effect at once
    const group = await groupOf(me);
    if (!allow(group)) throw new HttpError(403, change ? "Your role cannot make this change." : "Your role cannot open this page.");
    const body = await fn({ group, me, req });
    if (change) invalidate("management");
    res.json(body);
  } catch (err) {
    sendError(res, err, "Request failed");
  }
};
/** A read, open to a role that may open any of these pages. */
const see = (pages: Page[], fn: (c: Ctx) => unknown) => run((group) => !pages.length || pages.some((x) => group.pages.includes(x)), false, fn);
/** A change. One about the whole group also needs a login that sees the whole group. */
const may = (write: Write, fn: (c: Ctx) => unknown) => run((group) => group.writes.includes(write) && (SCHOOL_WRITES.includes(write) || group.scope === "group"), true, fn);
const uuid = (req: Request) => z.string().uuid("Invalid id.").parse(req.params.id);
const actor = ({ me, req }: Ctx): g.Actor => ({ profile: me, email: req.user!.email, name: req.user!.fullName ?? req.user!.email, ip: clientIp(req) });
const text = (q: unknown) => (typeof q === "string" ? q : "");

const HOME: Page = "dashboard/group-dashboard", OVERVIEW: Page = "education-group/group-overview", DRILL: Page = "education-group/drill-down", FINANCE: Page = "education-group/group-finance",
  POLICY: Page = "education-group/policies-and-access", BOOKS: Page = "education-group/consolidation", CAPACITY: Page = "education-group/capacity-planner", MODEL: Page = "education-group/operating-model", COLLEGES: Page = "education-group/colleges";

managementRouter.get("/me", see([], ({ group, me, req }) => v.me(group, me, req.user!.fullName ?? req.user!.email)));

// Help & Support: any member may ask My Class Assist for help, and sees only their own tickets
const newTicket = z.object({
  subject: z.string().trim().min(3, "Enter a short subject.").max(255),
  category: z.string().trim().min(1).max(50).default("General"),
  priority: z.enum(support.PRIORITIES).optional(),
  subtopic: z.string().trim().max(60).optional(),
  body: z.string().trim().min(1, "Describe the problem.").max(5000),
});
const named = (req: Request) => req.user!.fullName ?? req.user!.email;
managementRouter.get("/support/categories", see([], async () => ({ categories: await activeCategories() })));
managementRouter.get("/support/tickets", see([], async ({ me }) => ({ tickets: await support.listOwnTickets(me) })));
managementRouter.post("/support/tickets", see([], ({ group, me, req }) => support.createSchoolTicket(null, { profileId: me, name: `${named(req)} (${group.name})` }, newTicket.parse(req.body))));
managementRouter.get("/support/tickets/:id", see([], ({ me, req }) => support.getOwnTicket(me, uuid(req))));
managementRouter.post("/support/tickets/:id/messages", see([], ({ me, req }) => support.addOwnMessage(me, named(req), uuid(req), z.object({ body: z.string().trim().min(1, "Write a message.").max(5000) }).parse(req.body).body)));
managementRouter.get("/notifications", see([], ({ group, me }) => v.notifications(group, me)));
managementRouter.post("/notifications/read", see([], ({ me, req }) => v.markRead(me, req.body)));
managementRouter.get("/overview", see([HOME], ({ group, req }) => v.overview(group, req.query.school)));
managementRouter.get("/comparison", see([HOME, "reports/reports"], ({ group }) => v.comparison(group)));
managementRouter.get("/calendar", see(["dashboard/school-calendar"], ({ group, req }) => v.calendar(group, text(req.query.from), text(req.query.to))));

managementRouter.get("/plans", see([OVERVIEW], ({ group }) => plans(group)));
managementRouter.get("/group", see([OVERVIEW, DRILL], ({ group }) => v.groupView(group)));
managementRouter.get("/compare", see([DRILL], ({ group }) => v.compare(group)));
managementRouter.get("/drill", see([DRILL, OVERVIEW], ({ group, req }) => v.drill(group, req.query.school)));
managementRouter.get("/colleges", see([COLLEGES], ({ group }) => v.colleges(group)));
managementRouter.get("/finance", see([FINANCE], ({ group }) => v.groupFinance(group)));
managementRouter.get("/fee-rules", see([FINANCE], ({ group }) => g.feeRules(group)));
managementRouter.get("/policies", see([POLICY], ({ group }) => g.policies(group)));
managementRouter.get("/staff-moves", see([POLICY], ({ group }) => p.staffMoves(group)));
managementRouter.get("/access", see([POLICY], ({ group }) => p.accessByRole(group)));
managementRouter.get("/consolidation", see([BOOKS], ({ group }) => p.consolidation(group)));
managementRouter.get("/demand", see([CAPACITY], ({ group }) => p.demand(group)));
managementRouter.get("/projects", see([CAPACITY], ({ group }) => p.projects(group)));
managementRouter.get("/shared-services", see([MODEL], ({ group }) => p.sharedServices(group)));
managementRouter.get("/contracts", see([MODEL], ({ group }) => p.contracts(group)));
managementRouter.get("/approval-matrix", see([MODEL], ({ group }) => p.approvalMatrix(group)));
managementRouter.get("/targets", see([MODEL], ({ group }) => p.targets(group)));
managementRouter.get("/branches", see(["branches/branches"], ({ group }) => b.profiles(group)));
managementRouter.get("/scorecard", see(["branches/branches"], ({ group }) => b.scorecard(group)));
managementRouter.get("/transfers", see(["branches/branches"], ({ group }) => b.transfers(group)));
managementRouter.get("/branch-settings", see(["branches/branch-settings"], ({ group }) => b.settings(group)));
managementRouter.get("/academics", see(["academics/academics"], ({ group, req }) => b.academics(group, req.query.school)));
managementRouter.get("/performance-finance", see(["finance/finance", "reports/reports"], ({ group }) => v.performanceFinance(group)));
managementRouter.get("/admissions", see(["admissions/admissions", "reports/reports"], ({ group }) => v.admissions(group)));
managementRouter.get("/staff", see(["staff/staff-payroll", "reports/reports"], ({ group }) => v.staffPayroll(group)));
managementRouter.get("/operations", see(["operations/operations"], ({ group }) => v.operations(group)));

// ── academics, finance, admissions, staff and operations ──
const ACADEMICS: Page = "academics/academics", MONEY: Page = "finance/finance", ADM: Page = "admissions/admissions", STAFF: Page = "staff/staff-payroll", OPS: Page = "operations/operations";
managementRouter.get("/progress-cards", see([ACADEMICS], ({ group, req }) => f.progressCards(group, req.query.school)));
managementRouter.get("/finance-live", see([MONEY], ({ group }) => f.liveFinance(group)));
managementRouter.get("/fee-collection", see([MONEY], ({ group, req }) => f.feeCollection(group, req.query.school)));
managementRouter.get("/outstanding", see([MONEY], ({ group }) => f.outstanding(group)));
managementRouter.get("/income-spending", see([MONEY], ({ group, req }) => f.incomeAndSpending(group, req.query.school)));
managementRouter.get("/funnel", see([ADM], ({ group }) => f.funnel(group)));
managementRouter.get("/student-strength", see([ADM], ({ group }) => f.strengthByClass(group)));
managementRouter.get("/seat-matrix", see([ADM], ({ group }) => f.seats(group)));
managementRouter.get("/seat-tracking", see([ADM], ({ group }) => f.tracking(group)));
managementRouter.get("/merit-list", see([ADM], ({ group, req }) => f.merit(group, req.query.school, req.query.programme)));
managementRouter.get("/staff-strength", see([STAFF], ({ group }) => o.staff(group)));
managementRouter.get("/payroll", see([STAFF], ({ group, req }) => o.payroll(group, req.query.school)));
managementRouter.get("/hr-analytics", see([STAFF], ({ group }) => o.analytics(group)));
managementRouter.get("/compliance", see([STAFF], ({ group }) => o.compliance(group)));
managementRouter.get("/principal-leave", see([STAFF], ({ group }) => o.principalLeave(group)));
managementRouter.get("/transport", see([OPS], ({ group }) => o.transport(group)));
managementRouter.get("/hostel", see([OPS], ({ group }) => o.hostel(group)));
managementRouter.get("/library", see([OPS], ({ group }) => o.library(group)));
managementRouter.get("/store", see([OPS], ({ group }) => o.store(group)));
managementRouter.get("/safety", see([OPS], ({ group }) => o.safety(group)));
managementRouter.get("/canteen", see([OPS], ({ group }) => o.wallet(group)));
managementRouter.get("/houses", see([OPS], ({ group }) => o.houses(group)));
managementRouter.get("/reports", see(["reports/reports"], ({ group }) => reports(group)));

// ── the changes the management can make, each checked against the role ──
managementRouter.post("/offers/release", may("admissions", (c) => f.release(c.group, c.req.body, actor(c))));
managementRouter.post("/offers/:id", may("admissions", (c) => f.offerAction(c.group, uuid(c.req), c.req.body, actor(c))));
managementRouter.post("/merit-list/publish", may("admissions", (c) => f.publishMerit(c.group, c.req.body, actor(c))));
managementRouter.post("/compliance/:id/filed", may("compliance", (c) => o.markFiled(c.group, uuid(c.req), c.req.body, actor(c))));
managementRouter.post("/principal-leave/:id", may("principal-leave", (c) => o.decidePrincipalLeave(c.group, uuid(c.req), c.req.body, actor(c))));
managementRouter.post("/fee-rules/:key/apply", may("fee-rules", (c) => g.applyRule(c.group, c.req.params.key, actor(c))));
managementRouter.post("/policies/:id/push", may("policies", (c) => g.pushPolicy(c.group, uuid(c.req), actor(c))));
managementRouter.get("/certificates/:id/people", run((group) => group.writes.includes("certificates"), false, ({ group, req }) => g.assignees(group, uuid(req))));
managementRouter.post("/certificates/:id/assign", may("certificates", (c) => g.assign(c.group, uuid(c.req), c.req.body, actor(c))));
managementRouter.post("/staff-moves", may("moves", (c) => p.requestMove(c.group, c.req.body, actor(c))));
managementRouter.post("/staff-moves/:id/approve", may("moves", (c) => p.approveMove(c.group, uuid(c.req), actor(c))));
managementRouter.post("/access", may("access", (c) => p.setScope(c.group, c.req.body, actor(c))));
managementRouter.post("/entities/:id", may("entities", (c) => p.saveEntity(c.group, uuid(c.req), c.req.body, actor(c))));
managementRouter.post("/intercompany", may("intercompany", (c) => p.saveIntercompany(c.group, c.req.body, actor(c))));
managementRouter.delete("/intercompany/:id", may("intercompany", (c) => p.remove("edu_intercompany", c.group, uuid(c.req), actor(c))));
managementRouter.post("/projects", may("projects", (c) => p.saveProject(c.group, c.req.body, actor(c))));
managementRouter.post("/projects/:id/recovery", may("projects", (c) => p.askRecovery(c.group, uuid(c.req), actor(c))));
managementRouter.delete("/projects/:id", may("projects", (c) => p.remove("edu_projects", c.group, uuid(c.req), actor(c))));
managementRouter.post("/shared-services", may("services", (c) => p.saveService(c.group, c.req.body, actor(c))));
managementRouter.delete("/shared-services/:id", may("services", (c) => p.remove("edu_shared_services", c.group, uuid(c.req), actor(c))));
managementRouter.post("/contracts", may("contracts", (c) => p.saveContract(c.group, c.req.body, actor(c))));
managementRouter.post("/contracts/:id/renew", may("contracts", (c) => p.startRenewal(c.group, uuid(c.req), actor(c))));
managementRouter.delete("/contracts/:id", may("contracts", (c) => p.remove("edu_contracts", c.group, uuid(c.req), actor(c))));
managementRouter.post("/approval-matrix", may("matrix", (c) => p.saveMatrix(c.group, c.req.body, actor(c))));
managementRouter.post("/targets", may("targets", (c) => p.saveTarget(c.group, c.req.body, actor(c))));
managementRouter.post("/branch-targets", may("targets", (c) => p.saveBranchTargets(c.group, c.req.body, actor(c))));
managementRouter.post("/branch-settings", may("branch-config", (c) => b.saveConfig(c.group, c.req.body, actor(c))));

// ── Ask AI, for groups whose plan has the assistant ──
const assistant = (group: Group) => { if (!group.members.some((m) => m.modules.includes("school_assistant"))) throw new HttpError(403, "The assistant is not part of your group's plan."); };
managementRouter.post("/assist/chat", see([], ({ group, me, req }) => {
  assistant(group);
  const body = z.object({ messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().min(1).max(4000) })).min(1).max(24), page: z.string().max(200).optional(), guide: z.string().max(8000).optional() }).parse(req.body);
  return managementChat(body.messages, body.page, body.guide ?? "", group, me);
}));
managementRouter.post("/assist/transcribe", express.raw({ type: "audio/*", limit: "2mb" }), see([], ({ group, me, req }) => {
  assistant(group);
  const mime = String(req.headers["content-type"] ?? "audio/webm").split(";")[0];
  return transcribeAudio(req.body, mime, me);
}));
