import express, { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { authGuard } from "../../middleware/authGuard";
import { requireRoles } from "../../middleware/rbacGuard";
import { requireInstitutionId } from "../../lib/tenant";
import { HttpError, sendError } from "../../lib/http-error";
import * as s from "./library.service";
import * as d from "./library-desks.service";
import * as lib from "../school/lib.service";
import * as lb2 from "../school/lib2.service";
import { libraryChat } from "./library-assist";
import { transcribe as transcribeAudio } from "../admin/assist.service";
import * as t from "../teacher/teacher.service";
import * as m from "../teacher/teacher-me.service";
import { categoryGate } from "../school/role-category.service";

/**
 * The Library portal. Only the Librarian gets in; every handler works on the signed-in person's own school. Books,
 * copies, members, loans, fines and rules are the School Admin library module's records; the desk may change the amounts,
 * periods and limits of the rules, and may waive a fine with a reason.
 */
export const libraryRouter = Router();

export const LIBRARY_ROLES = ["Librarian"];
libraryRouter.use(authGuard);
libraryRouter.use(requireRoles(...LIBRARY_ROLES));
// the portal is the school's Library module; without it in the plan there is nothing here to open
libraryRouter.use((req: Request, res: Response, next: NextFunction) => {
  const u = req.user;
  if (!u || u.role === "SuperAdmin" || (u.modules ?? []).includes("library")) return next();
  res.status(403).json({ error: "Your school's plan does not include the Library. Ask your administrator to add the module.", code: "MODULE_NOT_IN_PLAN" });
});

type Ctx = { inst: string; me: string; role: string; mods: string[]; req: Request };
const h = (fn: (c: Ctx) => Promise<unknown>, status = 200) => async (req: Request, res: Response, _n: NextFunction) => {
  try {
    const inst = requireInstitutionId(req, typeof req.query.institution_id === "string" ? req.query.institution_id : undefined);
    const me = req.user?.profileId;
    if (!me) throw new HttpError(401, "Sign in again.");
    res.status(status).json(await fn({ inst, me, role: req.user?.role ?? "", mods: req.user?.modules ?? [], req }));
  } catch (err) {
    sendError(res, err, "Request failed");
  }
};
const uuid = (req: Request) => z.string().uuid("Invalid id.").parse(req.params.id);
const any = (...codes: string[]) => (req: Request, res: Response, next: NextFunction) => {
  const u = req.user;
  if (!u || u.role === "SuperAdmin" || codes.some((c) => (u.modules ?? []).includes(c))) return next();
  res.status(403).json({ error: "This feature is not included in your school's plan.", code: "MODULE_NOT_IN_PLAN" });
};
const self = any("employee_self_service");

// ── dashboard, the sidebar badge, the bell and search ──
// role categories (Staff Management > Roles & Permissions) can only narrow what this portal allows
libraryRouter.use(categoryGate("library"));

libraryRouter.get("/me", h(({ inst, me }) => s.me(inst, me)));
libraryRouter.get("/dashboard", h(({ inst }) => s.dashboard(inst)));
libraryRouter.get("/notifications", h(({ inst, me }) => s.notifications(inst, me)));
libraryRouter.post("/notifications/read", h(({ inst, me, req }) => s.markRead(inst, me, req.body)));
libraryRouter.get("/search", h(({ inst, req }) => s.search(inst, req.query.q)));
libraryRouter.get("/sent-messages", h(({ inst }) => s.sentMessages(inst)));

// ── staff exit clearance (blocks HR's final settlement until cleared) ──
libraryRouter.get("/exit-clearance", any("hr_payroll"), h(({ inst }) => s.clearance(inst)));
libraryRouter.post("/exit-clearance/:id", any("hr_payroll"), h(({ inst, me, req }) => s.markCleared(inst, me, uuid(req))));

// ── catalogue: categories, books, copies ──
libraryRouter.get("/categories", h(({ inst }) => s.categories(inst)));
libraryRouter.post("/categories", h(({ inst, req }) => s.addCategory(inst, req.body), 201));
libraryRouter.post("/categories/from-books", h(({ inst }) => lib.categoriesFromBooks(inst), 201));
libraryRouter.patch("/categories/:id", h(({ inst, req }) => lib.setCategory(inst, uuid(req), req.body)));
libraryRouter.get("/books", h(({ inst }) => s.catalogue(inst)));
libraryRouter.get("/books/new", h(({ inst }) => s.newBook(inst)));
libraryRouter.post("/books", h(({ inst, req }) => s.addBook(inst, req.body), 201));
libraryRouter.get("/copies", h(({ inst }) => s.register(inst)));
libraryRouter.post("/copies", h(({ inst, req }) => lib.addCopies(inst, req.body), 201));
// a desk copy is issued and returned through circulation, so "Issued" cannot be set by hand here
libraryRouter.patch("/copies/:id", h(({ inst, req }) => {
  const body = z.object({ status: z.enum(["Available", "Reference only", "Damaged", "Lost"]).optional(), shelf: z.string().optional(), call_no: z.string().optional() }).strict().parse(req.body);
  return lib.setCopy(inst, uuid(req), body);
}));

// ── members: students and staff, each with a card ──
libraryRouter.get("/members/:kind", h(({ inst, req }) => d.members(inst, req.params.kind)));
libraryRouter.get("/member/:id", h(({ inst, req }) => d.member(inst, uuid(req))));
libraryRouter.patch("/members/:id", h(({ inst, req }) => lb2.setMember(inst, uuid(req), req.body)));

// ── issue desk and loans ──
libraryRouter.get("/desk", h(({ inst }) => d.deskExamples(inst)));
libraryRouter.get("/find-member", h(({ inst, req }) => d.findMember(inst, req.query.q)));
libraryRouter.get("/lookup", h(({ inst, req }) => d.lookup(inst, req.query.code)));
libraryRouter.post("/issues", h(({ inst, req }) => lb2.issueBook(inst, req.body), 201));
libraryRouter.get("/loans", h(({ inst }) => d.onLoan(inst)));

// ── return desk, renewals, overdue and history ──
libraryRouter.post("/issues/:id/return", h(({ inst, me, req }) => lb2.returnBook(inst, uuid(req), req.body, me)));
libraryRouter.post("/issues/:id/renew", h(({ inst, req }) => lb2.renew(inst, uuid(req))));
libraryRouter.post("/issues/:id/lost", h(({ inst, me, req }) => lb2.markLost(inst, uuid(req), me)));
libraryRouter.get("/overdue", h(({ inst }) => s.overdue(inst)));
libraryRouter.post("/reminders", h(({ inst, me, mods, req }) => s.sendReminders(inst, me, mods, req.body), 201));
libraryRouter.get("/returns", h(({ inst }) => d.returns(inst)));

// ── fines: collected here or in Fee & Finance; a waiver from the desk needs its reason ──
libraryRouter.get("/fines", h(({ inst, me }) => d.fines(inst, me)));
libraryRouter.patch("/fines/:id", h(({ inst, role, me, req }) => lb2.settleFine(inst, uuid(req), req.body, role, me)));
libraryRouter.get("/rules", h(({ inst }) => d.rules(inst)));
libraryRouter.put("/rules", h(({ inst, req }) => d.saveRules(inst, req.body)));

// ── reports ──
libraryRouter.get("/reports/circulation", h(({ inst }) => d.circulation(inst)));
libraryRouter.get("/reports/stock", h(({ inst }) => d.stock(inst)));

// ── staff self-service shared with the other staff portals (the same screens call these paths) ──
libraryRouter.get("/help/categories", h(({ inst }) => t.helpCategories(inst)));
libraryRouter.get("/help/tickets", h(({ inst, me }) => t.myTickets(inst, me)));
libraryRouter.post("/help/tickets", h(({ inst, me, req }) => t.raiseTicket(inst, me, req.body, "Staff"), 201));
libraryRouter.post("/help/tickets/:id/rate", h(({ inst, me, req }) => t.rateTicket(inst, me, uuid(req), req.body)));
libraryRouter.get("/calendar", h(({ inst, me, req }) => {
  const r = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(req.query);
  return t.calendar(inst, me, r.from, r.to);
}));
libraryRouter.get("/payslips", self, h(({ inst, me, req }) => m.payslips(inst, me, typeof req.query.month === "string" ? req.query.month : undefined)));
libraryRouter.get("/claims", self, h(({ inst, me }) => m.claims(inst, me)));
libraryRouter.post("/claims", self, h(({ inst, me, req }) => m.submitClaim(inst, me, req.body), 201));

// ── assistant (library records only) ──
libraryRouter.post("/assist/chat", any("school_assistant"), h(({ inst, me, req }) => {
  const b = z.object({ messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().trim().min(1).max(4000) })).min(1).max(20), page: z.string().trim().max(200).optional(), guide: z.string().max(6000).optional() }).parse(req.body);
  if (b.messages[b.messages.length - 1].role !== "user") throw new HttpError(400, "Ask a question first.");
  return libraryChat(b.messages, b.page, b.guide ?? "", inst, me, req.user?.roleDisplayName ?? "");
}));
libraryRouter.post("/assist/transcribe", any("school_assistant"), express.raw({ type: "audio/*", limit: "2mb" }), h(({ me, req }) => {
  const mime = String(req.headers["content-type"] ?? "audio/webm").split(";")[0];
  if (!Buffer.isBuffer(req.body)) throw new HttpError(400, "Send the recording as audio.");
  return transcribeAudio(req.body, mime, me);
}));
