import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { authGuard } from "../../middleware/authGuard";
import { requireInstitutionId } from "../../lib/tenant";
import { HttpError, sendError } from "../../lib/http-error";
import { auditRead } from "../../lib/health-privacy";
import { COUNSELLOR, HEALTH_ROLES, NURSE } from "./health-rules";
import type { Sender } from "./health-notify";
import * as s from "./health.service";
import * as r from "./records.service";
import * as c from "./care.service";
import * as co from "./counselling.service";
import * as rp from "./reports.service";
import * as t from "../teacher/teacher.service";
import * as m from "../teacher/teacher-me.service";

/**
 * The Health & Counselling portal (/api/v1/health-desk; /api/v1/health is the server's own health check). Only the
 * school nurse and counsellor get in, each for their own school. Clinical records are written by the nurse;
 * counselling notes by the counsellor. The records are the School Admin health module's own. Nothing here is sent to an
 * AI assistant: the portal has none. Every read is recorded; what was written never reaches the audit trail or a log.
 */
export const healthDeskRouter = Router();

healthDeskRouter.use(authGuard);
// unlike other portals the platform's Super Admin is not let in: these are children's health records
healthDeskRouter.use((req: Request, res: Response, next: NextFunction) => {
  if (req.user && HEALTH_ROLES.includes(req.user.role)) return next();
  res.status(req.user ? 403 : 401).json({ error: req.user ? "Only the school nurse and counsellor can open health records." : "Authentication required." });
});
// the portal is the school's Health & Welfare module; without it in the plan there is nothing here to open
healthDeskRouter.use((req: Request, res: Response, next: NextFunction) => {
  if ((req.user?.modules ?? []).includes("health_welfare")) return next();
  res.status(403).json({ error: "Your school's plan does not include Health & Welfare. Ask your administrator to add the module.", code: "MODULE_NOT_IN_PLAN" });
});

type Ctx = { inst: string; me: string; role: string; from: Sender; req: Request };
const h = (fn: (c: Ctx) => Promise<unknown>, status = 200) => async (req: Request, res: Response, _n: NextFunction) => {
  try {
    // the school is always the signed-in person's own; asking for another one is refused
    const inst = requireInstitutionId(req, typeof req.query.institution_id === "string" ? req.query.institution_id : undefined);
    const me = req.user?.profileId;
    if (!me) throw new HttpError(401, "Sign in again.");
    res.setHeader("Cache-Control", "no-store");
    res.status(status).json(await fn({ inst, me, role: req.user?.role ?? "", from: { profile: me, mods: req.user?.modules ?? [] }, req }));
  } catch (err) {
    sendError(res, err, "Request failed");
  }
};
const uuid = (req: Request) => z.string().uuid("Invalid id.").parse(req.params.id);
const only = (role: string, error: string) => (req: Request, res: Response, next: NextFunction) => (req.user?.role === role ? next() : void res.status(403).json({ error }));
export const nurse = only(NURSE, "Only the school nurse can do this.");
export const counsellor = only(COUNSELLOR, "Only the school counsellor can do this.");
const any = (...codes: string[]) => (req: Request, res: Response, next: NextFunction) => {
  if (codes.some((x) => (req.user?.modules ?? []).includes(x))) return next();
  res.status(403).json({ error: "This feature is not included in your school's plan.", code: "MODULE_NOT_IN_PLAN" });
};
const self = any("employee_self_service");
const seen = auditRead("health");

// ── dashboard, the sidebar badge, the bell, search, sent messages and settings ──
healthDeskRouter.get("/me", h(({ inst, me, role }) => s.me(inst, me, role)));
healthDeskRouter.get("/dashboard", seen, h(({ inst }) => s.dashboard(inst)));
healthDeskRouter.get("/notifications", h(({ inst, me }) => s.notifications(inst, me)));
healthDeskRouter.post("/notifications/read", h(({ inst, me, req }) => s.markRead(inst, me, req.body)));
healthDeskRouter.get("/search", seen, h(({ inst, req }) => s.search(inst, req.query.q)));
healthDeskRouter.get("/sent-messages", seen, h(({ inst }) => s.sentMessages(inst)));
healthDeskRouter.get("/settings", h(({ inst }) => s.settingsView(inst)));
healthDeskRouter.post("/settings/request", h(({ inst, me, req }) => s.requestChange(inst, me, req.body), 201));

// ── medical records: both read; the nurse writes ──
healthDeskRouter.get("/profiles", seen, h(({ inst }) => r.profiles(inst)));
healthDeskRouter.get("/profiles/:id", seen, h(({ inst, req }) => r.profile(inst, uuid(req))));
healthDeskRouter.put("/profiles/:id", nurse, h(({ inst, req }) => r.saveProfile(inst, uuid(req), req.body)));
healthDeskRouter.get("/alerts", seen, h(({ inst }) => r.alerts(inst)));
healthDeskRouter.get("/vaccinations", seen, h(({ inst }) => r.vaccinations(inst)));
healthDeskRouter.post("/vaccinations/:id/remind", nurse, h(({ inst, from, req }) => r.remind(inst, uuid(req), from), 201));
healthDeskRouter.post("/vaccinations/:id/given", nurse, h(({ inst, req }) => r.markGiven(inst, uuid(req), req.body)));
healthDeskRouter.get("/medication", seen, h(({ inst }) => r.register(inst)));
healthDeskRouter.post("/medication", nurse, h(({ inst, me, req }) => r.addMedicine(inst, me, req.body), 201));
healthDeskRouter.post("/medication/:id/dose", nurse, h(({ inst, me, req }) => r.giveDose(inst, me, uuid(req)), 201));
healthDeskRouter.post("/medication/:id/ask-consent", nurse, h(({ inst, from, req }) => r.askConsent(inst, uuid(req), from), 201));
healthDeskRouter.get("/consents", seen, h(({ inst }) => r.consents(inst)));
healthDeskRouter.post("/consents/:id", nurse, h(({ inst, from, req }) => r.decideConsent(inst, uuid(req), req.body, from)));
healthDeskRouter.get("/consents/:id/document", seen, h(({ inst, req }) => r.consentDocument(inst, uuid(req))));
healthDeskRouter.post("/updates/:id", nurse, h(({ inst, from, req }) => r.decideUpdate(inst, uuid(req), req.body, from)));
healthDeskRouter.get("/updates/:id/document", seen, h(({ inst, req }) => r.updateDocument(inst, uuid(req))));

// ── infirmary, visit log and screening ──
healthDeskRouter.get("/sick-room", seen, h(({ inst }) => c.sickRoom(inst)));
healthDeskRouter.get("/check-in", nurse, seen, h(({ inst }) => c.checkInOptions(inst)));
healthDeskRouter.post("/check-in", nurse, h(({ inst, me, from, req }) => c.checkIn(inst, me, req.body, from), 201));
healthDeskRouter.get("/register", seen, h(({ inst }) => c.register(inst)));
healthDeskRouter.post("/visits/:id/status", nurse, h(({ inst, from, req }) => c.discharge(inst, uuid(req), req.body, from)));
healthDeskRouter.get("/visit-log", seen, h(({ inst }) => c.visitLog(inst)));
healthDeskRouter.get("/screening", seen, h(({ inst }) => c.screening(inst)));
healthDeskRouter.post("/screening", nurse, h(({ inst, me, from, req }) => c.measure(inst, me, req.body, from), 201));

// ── incidents: either of them records and follows up ──
healthDeskRouter.get("/incidents", seen, h(({ inst }) => c.incidents(inst)));
healthDeskRouter.post("/incidents", h(({ inst, from, req }) => c.addIncident(inst, req.body, from), 201));
healthDeskRouter.post("/incidents/:id/status", h(({ inst, req }) => c.setIncident(inst, uuid(req), req.body)));

// ── counselling: appointments, session records, referrals and parents' requests ──
healthDeskRouter.get("/counselling", seen, h(({ inst, role }) => co.appointments(inst, role)));
healthDeskRouter.post("/counselling", h(({ inst, req }) => co.book(inst, req.body), 201));
healthDeskRouter.post("/counselling/:id/status", h(({ inst, req }) => co.mark(inst, uuid(req), req.body)));
healthDeskRouter.get("/counselling-records", seen, h(({ inst, role }) => co.records(inst, role)));
healthDeskRouter.post("/counselling/:id/record", counsellor, h(({ inst, me, role, req }) => co.record(inst, me, role, uuid(req), req.body), 201));
healthDeskRouter.get("/counselling/:id/notes", seen, h(({ inst, role, req }) => co.notes(inst, role, uuid(req))));
healthDeskRouter.post("/counselling/:id/notes", counsellor, h(({ inst, me, role, req }) => co.addNote(inst, me, role, uuid(req), req.body), 201));
healthDeskRouter.post("/counselling-notes/:id/share", counsellor, h(({ inst, role, req }) => co.shareNote(inst, role, uuid(req), req.body)));
healthDeskRouter.get("/referrals", seen, h(({ inst, role }) => co.referrals(inst, role)));
healthDeskRouter.post("/referrals", h(({ inst, me, role, req }) => co.refer(inst, me, role, req.body), 201));
healthDeskRouter.post("/referrals/:id", h(({ inst, req }) => co.updateReferral(inst, uuid(req), req.body)));
healthDeskRouter.get("/counselling-requests", seen, h(({ inst, role }) => co.requests(inst, role)));
healthDeskRouter.post("/counselling-requests/:id", h(({ inst, from, req }) => co.decideRequest(inst, uuid(req), req.body, from)));

// ── reports and downloads ──
healthDeskRouter.get("/reports", seen, h(({ inst }) => rp.reportCounts(inst)));
healthDeskRouter.get("/reports/:key", seen, h(({ inst, req }) => rp.report(inst, String(req.params.key))));

// ── staff self-service shared with the other staff portals (the same screens call these paths) ──
healthDeskRouter.get("/help/categories", h(({ inst }) => t.helpCategories(inst)));
healthDeskRouter.get("/help/tickets", h(({ inst, me }) => t.myTickets(inst, me)));
healthDeskRouter.post("/help/tickets", h(({ inst, me, req }) => t.raiseTicket(inst, me, req.body, "Staff"), 201));
healthDeskRouter.post("/help/tickets/:id/rate", h(({ inst, me, req }) => t.rateTicket(inst, me, uuid(req), req.body)));
healthDeskRouter.get("/calendar", h(({ inst, me, req }) => {
  const q = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(req.query);
  return t.calendar(inst, me, q.from, q.to);
}));
healthDeskRouter.get("/payslips", self, h(({ inst, me, req }) => m.payslips(inst, me, typeof req.query.month === "string" ? req.query.month : undefined)));
healthDeskRouter.get("/claims", self, h(({ inst, me }) => m.claims(inst, me)));
healthDeskRouter.post("/claims", self, h(({ inst, me, req }) => m.submitClaim(inst, me, req.body), 201));
