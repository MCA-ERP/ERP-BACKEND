import express, { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { authGuard } from "../../middleware/authGuard";
import { requireRoles } from "../../middleware/rbacGuard";
import { requireInstitutionId } from "../../lib/tenant";
import { HttpError, sendError } from "../../lib/http-error";
import { auditRead } from "../../lib/health-privacy";
import { HOSTEL_ROLES, hostelRules } from "./hostel-rules";
import type { Sender } from "./hostel-notify";
import * as s from "./hostel.service";
import * as r from "./rooms.service";
import * as lv from "./leave.service";
import * as ms from "./mess.service";
import * as cp from "./complaints.service";
import * as rp from "./reports.service";
import * as cam from "../school/campus.service";
import { hostelChat } from "./hostel-assist";
import { transcribe as transcribeAudio } from "../admin/assist.service";
import * as t from "../teacher/teacher.service";
import * as m from "../teacher/teacher-me.service";

/**
 * The Hostel portal. Only the hostel warden gets in; every handler works on the signed-in person's own school. Hostels,
 * rooms, beds, allocations, the mess, the canteen and complaints are the School Admin hostel module's records. Adding
 * hostels, room types, fees, hostel rules and the wardens stay with the School Admin.
 */
export const hostelRouter = Router();

hostelRouter.use(authGuard);
hostelRouter.use(requireRoles(...HOSTEL_ROLES));
// the portal is the school's Hostel or Cafeteria module; without either in the plan there is nothing here to open
hostelRouter.use((req: Request, res: Response, next: NextFunction) => {
  const u = req.user;
  if (!u || u.role === "SuperAdmin" || ["hostel", "cafeteria"].some((c) => (u.modules ?? []).includes(c))) return next();
  res.status(403).json({ error: "Your school's plan does not include the Hostel or Cafeteria. Ask your administrator to add the module.", code: "MODULE_NOT_IN_PLAN" });
});

type Ctx = { inst: string; me: string; mods: string[]; from: Sender; req: Request };
const h = (fn: (c: Ctx) => Promise<unknown>, status = 200) => async (req: Request, res: Response, _n: NextFunction) => {
  try {
    // the school is always the signed-in person's own; asking for another one is refused
    const inst = requireInstitutionId(req, typeof req.query.institution_id === "string" ? req.query.institution_id : undefined);
    const me = req.user?.profileId;
    if (!me) throw new HttpError(401, "Sign in again.");
    const mods = req.user?.modules ?? [];
    res.status(status).json(await fn({ inst, me, mods, from: { profile: me, mods }, req }));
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
/** Rooms, beds, residents and complaints need the Hostel module; the mess and canteen need it or the Cafeteria. */
const rooms = any("hostel");
const self = any("employee_self_service");
/** Reads that can carry a health alert are recorded, as everywhere else health words are shown. */
const seen = auditRead("health");

// ── dashboard, the sidebar badge, the bell, search, sent messages and settings ──
hostelRouter.get("/me", h(({ inst, me }) => s.me(inst, me)));
hostelRouter.get("/dashboard", h(({ inst, mods }) => s.dashboard(inst, mods)));
hostelRouter.get("/notifications", h(({ inst, me }) => s.notifications(inst, me)));
hostelRouter.post("/notifications/read", h(({ inst, me, req }) => s.markRead(inst, me, req.body)));
hostelRouter.get("/search", h(({ inst, req }) => s.search(inst, req.query.q)));
hostelRouter.get("/sent-messages", h(({ inst }) => s.sentMessages(inst)));
hostelRouter.get("/settings", h(({ inst }) => s.settingsView(inst)));
hostelRouter.post("/settings/request", h(({ inst, me, req }) => s.requestChange(inst, me, req.body), 201));

// ── hostels, floor plan, rooms and beds ──
hostelRouter.get("/hostels", rooms, h(({ inst }) => r.hostelCards(inst)));
hostelRouter.get("/floor-plan", rooms, h(({ inst }) => r.floorPlan(inst)));
hostelRouter.get("/rooms", rooms, h(({ inst }) => r.roomList(inst)));
hostelRouter.post("/rooms", rooms, h(({ inst, req }) => r.addRooms(inst, req.body), 201));
hostelRouter.patch("/rooms/:id", rooms, h(({ inst, req }) => r.setBlocked(inst, uuid(req), req.body)));
hostelRouter.get("/beds", rooms, h(({ inst }) => r.bedList(inst)));

// ── student allocation: applications, residents, room changes and vacating, parent app requests ──
hostelRouter.get("/allocation/options", rooms, h(({ inst }) => r.options(inst)));
hostelRouter.get("/applications", rooms, seen, h(({ inst, mods }) => r.applications(inst, undefined, mods)));
hostelRouter.post("/applications/:id/reject", rooms, h(({ inst, me, from, req }) => r.rejectApplication(inst, me, uuid(req), req.body, from)));
hostelRouter.post("/allocations", rooms, h(({ inst, me, from, req }) => r.allocateBed(inst, me, req.body, from), 201));
hostelRouter.post("/allocations/:id/move", rooms, h(({ inst, me, from, req }) => r.changeRoom(inst, me, uuid(req), req.body, from)));
hostelRouter.put("/allocations/:id/notes", rooms, h(({ inst, req }) => r.saveResident(inst, uuid(req), req.body)));
hostelRouter.get("/residents", rooms, seen, h(({ inst, mods }) => r.residents(inst, mods)));
hostelRouter.get("/residents/:id", rooms, seen, h(({ inst, mods, req }) => r.resident(inst, uuid(req), mods)));
hostelRouter.get("/room-changes", rooms, h(({ inst }) => r.roomChanges(inst)));
hostelRouter.post("/room-changes/:id", rooms, h(({ inst, me, from, req }) => r.decideChange(inst, me, uuid(req), req.body, from)));
hostelRouter.post("/vacate", rooms, h(({ inst, from, req }) => r.vacate(inst, req.body, from)));
hostelRouter.get("/parent-requests", rooms, h(({ inst }) => r.parentRequests(inst)));
hostelRouter.post("/parent-requests/:id", rooms, h(({ inst, me, from, req }) => r.decideParentRequest(inst, me, uuid(req), req.body, from)));

// ── outings and home leave (recorded and followed from a resident's details) ──
hostelRouter.get("/rules", rooms, h(({ inst }) => hostelRules(inst)));
hostelRouter.post("/outings", rooms, h(({ inst, me, from, req }) => lv.record(inst, me, req.body, from), 201));
hostelRouter.post("/outings/:id/action", rooms, h(({ inst, me, from, req }) => lv.move(inst, me, uuid(req), req.body, from)));
hostelRouter.post("/residents/:id/remind", rooms, h(({ inst, from, req }) => lv.remind(inst, uuid(req), from), 201));

// ── mess ──
hostelRouter.get("/menu", h(({ inst }) => ms.weeklyMenu(inst)));
hostelRouter.get("/meal-count", seen, h(({ inst, mods }) => ms.mealCount(inst, mods)));
hostelRouter.get("/meal-plans", h(({ inst }) => ms.plans(inst)));
hostelRouter.post("/meal-plans/change", h(({ inst, req }) => ms.changePlan(inst, req.body)));
hostelRouter.get("/feedback", h(({ inst }) => ms.feedback(inst)));
hostelRouter.post("/feedback/:id/raise", h(({ inst, me, req }) => ms.raiseWithMess(inst, me, uuid(req)), 201));

// ── canteen counter ──
hostelRouter.get("/canteen", h(({ inst }) => cam.canteen(inst)));
hostelRouter.get("/canteen/card/:id", seen, h(({ inst, req }) => cam.canteenCard(inst, uuid(req))));
hostelRouter.post("/canteen/sell", h(({ inst, req }) => cam.sell(inst, req.body), 201));
hostelRouter.get("/canteen/transactions", h(({ inst }) => ms.walletLedger(inst)));

// ── complaints ──
hostelRouter.get("/complaints", rooms, h(({ inst }) => cp.complaints(inst)));
hostelRouter.post("/complaints", rooms, h(({ inst, req }) => cp.add(inst, req.body), 201));
hostelRouter.post("/complaints/:id/action", rooms, h(({ inst, from, req }) => cp.act(inst, uuid(req), req.body, from)));

// ── reports and downloads ──
hostelRouter.get("/reports", rooms, seen, h(({ inst, mods }) => rp.overview(inst, mods)));

// ── staff self-service shared with the other staff portals (the same screens call these paths) ──
hostelRouter.get("/help/categories", h(({ inst }) => t.helpCategories(inst)));
hostelRouter.get("/help/tickets", h(({ inst, me }) => t.myTickets(inst, me)));
hostelRouter.post("/help/tickets", h(({ inst, me, req }) => t.raiseTicket(inst, me, req.body, "Staff"), 201));
hostelRouter.post("/help/tickets/:id/rate", h(({ inst, me, req }) => t.rateTicket(inst, me, uuid(req), req.body)));
hostelRouter.get("/calendar", h(({ inst, me, req }) => {
  const q = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(req.query);
  return t.calendar(inst, me, q.from, q.to);
}));
hostelRouter.get("/payslips", self, h(({ inst, me, req }) => m.payslips(inst, me, typeof req.query.month === "string" ? req.query.month : undefined)));
hostelRouter.get("/claims", self, h(({ inst, me }) => m.claims(inst, me)));
hostelRouter.post("/claims", self, h(({ inst, me, req }) => m.submitClaim(inst, me, req.body), 201));

// ── assistant (hostel records only) ──
hostelRouter.post("/assist/chat", any("school_assistant"), h(({ inst, me, req }) => {
  const b = z.object({ messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().trim().min(1).max(4000) })).min(1).max(20), page: z.string().trim().max(200).optional(), guide: z.string().max(6000).optional() }).parse(req.body);
  if (b.messages[b.messages.length - 1].role !== "user") throw new HttpError(400, "Ask a question first.");
  return hostelChat(b.messages, b.page, b.guide ?? "", inst, me, req.user?.roleDisplayName ?? "");
}));
hostelRouter.post("/assist/transcribe", any("school_assistant"), express.raw({ type: "audio/*", limit: "2mb" }), h(({ me, req }) => {
  const mime = String(req.headers["content-type"] ?? "audio/webm").split(";")[0];
  if (!Buffer.isBuffer(req.body)) throw new HttpError(400, "Send the recording as audio.");
  return transcribeAudio(req.body, mime, me);
}));
