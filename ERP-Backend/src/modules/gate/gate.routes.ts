import express, { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { authGuard } from "../../middleware/authGuard";
import { requireRoles } from "../../middleware/rbacGuard";
import { requireInstitutionId } from "../../lib/tenant";
import { HttpError, sendError } from "../../lib/http-error";
import * as g from "./gate.service";
import * as v from "./gate-visitors.service";
import * as p from "./gate-passes.service";
import * as mv from "./gate-movement.service";
import * as em from "./gate-emergency.service";
import * as cam from "../school/campus.service";
import { gateChat } from "./gate-assist";
import { transcribe as transcribeAudio } from "../admin/assist.service";
import * as t from "../teacher/teacher.service";
import * as m from "../teacher/teacher-me.service";
import { categoryGate } from "../school/role-category.service";

/**
 * The Visitor & Security portal. Only the Front Office & Security role gets in; every handler works on the signed-in
 * person's own school. Visitors, gate passes, incidents and emergency contacts are the School Admin's own records. No
 * route here approves a gate pass or a watch-list entry: the class teacher, Principal, Vice Principal and School Admin
 * do that.
 */
export const gateRouter = Router();

export const GATE_ROLES = ["FrontOfficeSecurity"];
gateRouter.use(authGuard);
gateRouter.use(requireRoles(...GATE_ROLES));
// the portal is the school's Front Office & Visitors module; without it in the plan there is nothing here to open
gateRouter.use((req: Request, res: Response, next: NextFunction) => {
  const u = req.user;
  if (!u || u.role === "SuperAdmin" || (u.modules ?? []).includes("visitors")) return next();
  res.status(403).json({ error: "Your school's plan does not include Front Office & Visitors. Ask your administrator to add the module.", code: "MODULE_NOT_IN_PLAN" });
});

type Ctx = { inst: string; me: string; mods: string[]; req: Request };
const h = (fn: (c: Ctx) => Promise<unknown>, status = 200) => async (req: Request, res: Response, _n: NextFunction) => {
  try {
    const inst = requireInstitutionId(req, typeof req.query.institution_id === "string" ? req.query.institution_id : undefined);
    const me = req.user?.profileId;
    if (!me) throw new HttpError(401, "Sign in again.");
    res.status(status).json(await fn({ inst, me, mods: req.user?.modules ?? [], req }));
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
gateRouter.use(categoryGate("gate"));

gateRouter.get("/me", h(({ inst, me }) => g.me(inst, me)));
gateRouter.get("/dashboard", h(({ inst }) => g.dashboard(inst)));
gateRouter.get("/notifications", h(({ inst, me }) => g.notifications(inst, me)));
gateRouter.post("/notifications/read", h(({ inst, me, req }) => g.markRead(inst, me, req.body)));
gateRouter.get("/search", h(({ inst, req }) => g.search(inst, req.query.q)));

// ── settings are read only; a change is asked of the School Admin ──
gateRouter.get("/settings", h(({ inst }) => g.settingsView(inst)));
gateRouter.post("/settings/request", h(({ inst, me, req }) => g.requestChange(inst, me, req.body), 201));
gateRouter.get("/sent-messages", h(({ inst }) => g.sentMessages(inst)));

// ── visitors ──
gateRouter.get("/visitors/desk", h(({ inst }) => v.checkInDesk(inst)));
gateRouter.post("/visitors/check-in", h(({ inst, me, req }) => v.checkIn(inst, me, req.body), 201));
gateRouter.get("/visitors/inside", h(({ inst }) => v.inCampus(inst)));
gateRouter.post("/visitors/:id/check-out", h(({ inst, req }) => v.checkOut(inst, uuid(req))));
gateRouter.get("/visitors/register", h(({ inst }) => v.register(inst)));
// the body is the raw JPG or PNG; its type is checked against the file's own first bytes, its size against 2 MB
gateRouter.post("/visitors/:id/photo", express.raw({ type: ["image/png", "image/jpeg"], limit: v.MAX_PHOTO }), h(({ inst, req }) =>
  v.savePhoto(inst, uuid(req), String(req.headers["content-type"] ?? "").split(";")[0], Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)), 201));
gateRouter.get("/visitors/:id/photo", h(({ inst, req }) => v.photoLink(inst, uuid(req))));
gateRouter.get("/watch-list", h(({ inst }) => v.watchList(inst)));
gateRouter.post("/watch-list", h(({ inst, me, req }) => v.addWatch(inst, me, req.body), 201));

// ── gate passes ──
gateRouter.get("/passes/students", h(({ inst }) => p.studentBoard(inst)));
gateRouter.get("/passes/students/:id/pickup", h(({ inst, req }) => p.pickupFor(inst, uuid(req))));
gateRouter.post("/passes/students/code", h(({ inst, me, req }) => p.sendPickupCode(inst, me, req.body), 201));
gateRouter.post("/passes/students", h(({ inst, me, req }) => p.requestStudentPass(inst, me, req.body), 201));
gateRouter.get("/passes/staff", h(({ inst }) => p.staffBoard(inst)));
gateRouter.post("/passes/staff", h(({ inst, me, req }) => p.requestStaffPass(inst, me, req.body), 201));
gateRouter.get("/passes/material", h(({ inst }) => p.materialBoard(inst)));
gateRouter.post("/passes/material", h(({ inst, me, req }) => p.requestMaterialPass(inst, me, req.body), 201));
gateRouter.post("/passes/:id/action", h(({ inst, me, req }) => p.passAction(inst, me, uuid(req), req.body)));
gateRouter.get("/pickup-requests", h(({ inst }) => p.pickupRequests(inst)));
gateRouter.post("/pickup-requests/:id/decline", h(({ inst, me, req }) => p.declinePickup(inst, me, uuid(req), req.body)));

// ── movement: head count, staff in and out, late arrivals, gate log ──
gateRouter.get("/movement/on-campus", h(({ inst }) => mv.headCount(inst)));
gateRouter.get("/movement/staff", h(({ inst }) => mv.staffDay(inst)));
gateRouter.get("/movement/late", h(({ inst }) => mv.lateArrivals(inst)));
gateRouter.post("/movement/late", h(({ inst, me, mods, req }) => mv.recordLate(inst, me, mods, req.body), 201));
gateRouter.get("/movement/log", h(({ inst }) => mv.gateLog(inst)));

// ── emergency: the School Admin's contacts, student contacts, alerts and drills ──
gateRouter.get("/records/emergency", h(({ inst }) => cam.emergencyContacts(inst)));
gateRouter.patch("/records/emergency/:id", h(({ inst, req }) => cam.editContact(inst, uuid(req), req.body)));
gateRouter.get("/emergency/students", h(({ inst }) => em.contactStudents(inst)));
gateRouter.get("/emergency/students/:id", h(({ inst, me, req }) => em.studentContact(inst, uuid(req), { id: me, email: req.user?.email ?? "" })));
gateRouter.get("/alerts", h(({ inst }) => em.alerts(inst)));
gateRouter.post("/alerts", h(({ inst, me, req }) => em.raiseAlert(inst, me, req.body), 201));
gateRouter.post("/alerts/:id/all-clear", h(({ inst, me, req }) => em.allClear(inst, me, uuid(req), req.body)));

// ── reports ──
gateRouter.get("/reports", h(({ inst, req }) => g.reports(inst, req.query.days)));

// ── staff self-service shared with the other staff portals (the same screens call these paths) ──
gateRouter.get("/help/categories", h(({ inst }) => t.helpCategories(inst)));
gateRouter.get("/help/tickets", h(({ inst, me }) => t.myTickets(inst, me)));
gateRouter.post("/help/tickets", h(({ inst, me, req }) => t.raiseTicket(inst, me, req.body, "Staff"), 201));
gateRouter.post("/help/tickets/:id/rate", h(({ inst, me, req }) => t.rateTicket(inst, me, uuid(req), req.body)));
gateRouter.get("/calendar", h(({ inst, me, req }) => {
  const r = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(req.query);
  return t.calendar(inst, me, r.from, r.to);
}));
gateRouter.get("/payslips", self, h(({ inst, me, req }) => m.payslips(inst, me, typeof req.query.month === "string" ? req.query.month : undefined)));
gateRouter.get("/claims", self, h(({ inst, me }) => m.claims(inst, me)));
gateRouter.post("/claims", self, h(({ inst, me, req }) => m.submitClaim(inst, me, req.body), 201));

// ── assistant (gate records only) ──
gateRouter.post("/assist/chat", any("school_assistant"), h(({ inst, me, req }) => {
  const b = z.object({ messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().trim().min(1).max(4000) })).min(1).max(20), page: z.string().trim().max(200).optional(), guide: z.string().max(6000).optional() }).parse(req.body);
  if (b.messages[b.messages.length - 1].role !== "user") throw new HttpError(400, "Ask a question first.");
  return gateChat(b.messages, b.page, b.guide ?? "", inst, me, req.user?.roleDisplayName ?? "");
}));
gateRouter.post("/assist/transcribe", any("school_assistant"), express.raw({ type: "audio/*", limit: "2mb" }), h(({ me, req }) => {
  const mime = String(req.headers["content-type"] ?? "audio/webm").split(";")[0];
  if (!Buffer.isBuffer(req.body)) throw new HttpError(400, "Send the recording as audio.");
  return transcribeAudio(req.body, mime, me);
}));
