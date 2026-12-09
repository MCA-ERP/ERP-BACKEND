import express, { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { auditRead } from "../../lib/health-privacy";
import { authGuard } from "../../middleware/authGuard";
import { requireRoles } from "../../middleware/rbacGuard";
import { requireInstitutionId } from "../../lib/tenant";
import { HttpError, sendError } from "../../lib/http-error";
import * as hm from "./parent-home.service";
import * as pf from "./parent-profile.service";
import * as ln from "./parent-learning.service";
import * as fe from "./parent-fees.service";
import * as sc from "./parent-school.service";
import * as mo from "./parent-more.service";
import * as li from "./parent-life.service";
import * as gp from "./parent-gatepass.service";
import * as ca from "./parent-care.service";
import { MAX_PRIVATE_FILE, PRIVATE_TYPES } from "../../lib/private-files";
import { parentChat } from "./parent-assist";
import { transcribe as transcribeAudio } from "../admin/assist.service";
import * as t from "../teacher/teacher.service";

/**
 * The Parent portal. Only a Parent gets in; the school and the account always come from the session, and every handler
 * works on the children linked to that account (see parent-core).
 */
export const parentRouter = Router();

export const PARENT_ROLES = ["Parent"];
parentRouter.use(authGuard);
parentRouter.use(requireRoles(...PARENT_ROLES));

/** Passes when the school's plan (and the Parent role) has any one of the modules. */
const any = (...codes: string[]) => (req: Request, res: Response, next: NextFunction) => {
  const u = req.user;
  if (!u || u.role === "SuperAdmin" || codes.some((c) => (u.modules ?? []).includes(c))) return next();
  res.status(403).json({ error: "Your school's plan does not include this feature.", code: "MODULE_NOT_IN_PLAN" });
};
// the portal itself is the school's Parent app module
parentRouter.use(any("parent_app"));

type Ctx = { inst: string; me: string; mods: string[]; req: Request };
const h = (fn: (c: Ctx) => Promise<unknown>, status = 200) => async (req: Request, res: Response, _n: NextFunction) => {
  try {
    const inst = requireInstitutionId(req);
    const me = req.user?.profileId;
    if (!me) throw new HttpError(401, "Sign in again.");
    res.status(status).json(await fn({ inst, me, mods: req.user?.modules ?? [], req }));
  } catch (err) {
    sendError(res, err, "Request failed");
  }
};
const uuid = (req: Request) => z.string().uuid("Invalid id.").parse(req.params.id);
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const child = (req: Request) => str(req.query.child);

const attendance = any("attendance");
const exams = any("exams");
const academics = any("academics");
const timetable = any("timetable");
const competitive = any("competitive_prep");
const fees = any("fees");
const homework = any("homework");
const online = any("online_classes", "homework");
const transport = any("transport");
const health = any("health_welfare");
const seen = auditRead("health");
const library = any("library");
const mess = any("cafeteria", "hostel");
const events = any("activities_events", "photo_gallery");
const house = any("house_points", "activities_events");
const talk = any("notifications", "school_diary", "chat", "sms_whatsapp", "whatsapp", "email");

// ── sidebar, bell, search ──
parentRouter.get("/me", h(({ inst, me, mods, req }) => hm.me(inst, me, mods, String(req.headers["user-agent"] ?? ""))));
parentRouter.get("/notifications", h(({ inst, me, mods }) => hm.notifications(inst, me, mods)));
parentRouter.post("/notifications/read", h(({ inst, me, mods, req }) => hm.markRead(inst, me, mods, req.body)));
parentRouter.get("/search", h(({ inst, me, mods, req }) => hm.search(inst, me, mods, req.query.q)));

// ── dashboard, house points, calendar, help desk ──
parentRouter.get("/dashboard", h(({ inst, me, mods, req }) => {
  const q = z.object({ tab: z.enum(hm.TABS).default("overview"), child: z.string().uuid().optional() }).parse(req.query);
  return hm.dashboard(inst, me, mods, q.tab, q.child);
}));
parentRouter.get("/house-points", house, h(({ inst, me, req }) => hm.housePoints(inst, me, child(req))));
parentRouter.get("/calendar", h(({ inst, me, req }) => {
  const q = z.object({ from: z.string(), to: z.string() }).parse(req.query);
  return hm.calendar(inst, me, q.from, q.to);
}));
parentRouter.get("/help/categories", h(({ inst }) => hm.helpCategories(inst)));
parentRouter.get("/help/tickets", h(({ inst, me }) => t.myTickets(inst, me)));
parentRouter.post("/help/tickets", h(({ inst, me, req }) => hm.raiseTicket(inst, me, req.body), 201));
parentRouter.post("/help/tickets/:id/rate", h(({ inst, me, req }) => t.rateTicket(inst, me, uuid(req), req.body)));

// ── parent profile, privacy and consent ──
parentRouter.get("/profile", h(({ inst, me }) => pf.profile(inst, me)));
parentRouter.put("/profile", h(({ inst, me, req }) => pf.saveProfile(inst, me, req.body)));
parentRouter.post("/profile/mobile", h(({ inst, me, req }) => pf.requestMobileChange(inst, me, req.body), 201));
parentRouter.get("/linked", h(({ inst, me }) => pf.linkedStudents(inst, me)));
parentRouter.post("/linked", h(({ inst, me, req }) => pf.requestLink(inst, me, req.body), 201));
parentRouter.get("/consents", h(({ inst, me }) => pf.consents(inst, me)));
parentRouter.post("/consents", h(({ inst, me, req }) => pf.setConsent(inst, me, req.body)));
parentRouter.post("/rights", h(({ inst, me, req }) => pf.useRight(inst, me, req.body), 201));

// ── learning ──
parentRouter.get("/academics/records", exams, h(({ inst, me, req }) => {
  const q = z.object({ tab: z.enum(["report-cards", "marks", "coscholastic", "schedule", "progress", "holistic", "seat"]).default("report-cards"), child: z.string().uuid().optional(), exam: z.string().uuid().optional() }).parse(req.query);
  return ln.records(inst, me, q.child, q.tab, q.exam);
}));
parentRouter.put("/academics/holistic", exams, h(({ inst, me, req }) => mo.saveObservation(inst, me, req.body)));
parentRouter.get("/academics/subjects", academics, h(({ inst, me }) => mo.subjects(inst, me)));
parentRouter.get("/academics/syllabus", academics, h(({ inst, me, req }) => ln.syllabus(inst, me, child(req))));
parentRouter.get("/academics/timetable", timetable, h(({ inst, me, req }) => ln.timetable(inst, me, child(req))));
parentRouter.get("/academics/competitive", competitive, h(({ inst, me, req }) => ln.competitive(inst, me, child(req))));
parentRouter.get("/attendance", attendance, h(({ inst, me, req }) => ln.attendance(inst, me, child(req))));
parentRouter.get("/attendance/arrivals", attendance, h(({ inst, me, req }) => mo.arrivals(inst, me, child(req))));
parentRouter.put("/attendance/alerts", attendance, h(({ inst, me, req }) => mo.saveAlerts(inst, me, req.body)));
parentRouter.get("/homework", homework, h(({ inst, me, req }) => ln.homework(inst, me, child(req))));
parentRouter.get("/online", online, h(({ inst, me, req }) => ln.online(inst, me, child(req))));

// ── fees: amounts and payment results are decided here, never by the browser ──
parentRouter.get("/fees", fees, h(({ inst, me, req }) => fe.fees(inst, me, child(req))));
parentRouter.get("/fees/all", fees, h(({ inst, me }) => fe.allFees(inst, me)));
parentRouter.get("/fees/structure", fees, h(({ inst, me, req }) => mo.feeStructure(inst, me, child(req))));
parentRouter.post("/fees/orders", fees, h(({ inst, me, req }) => fe.payOrderMany(inst, me, req.body), 201));
parentRouter.get("/store", fees, h(({ inst, me, req }) => mo.store(inst, me, child(req))));
parentRouter.post("/store/order", fees, h(({ inst, me, req }) => mo.storeOrder(inst, me, req.body), 201));
parentRouter.post("/store/verify", fees, h(({ inst, me, req }) => mo.storeVerify(inst, me, req.body)));
parentRouter.get("/fees/concession-types", fees, h(({ inst }) => mo.concessionTypes(inst)));
parentRouter.post("/fees/concession-requests", fees, h(({ inst, me, req }) => mo.askPercentConcession(inst, me, req.body), 201));
// the body is the raw PDF, JPG or PNG; its type is checked against the file's own first bytes, its size against 5 MB
parentRouter.post("/fees/concessions/:id/document", fees, express.raw({ type: ["application/pdf", "image/png", "image/jpeg"], limit: mo.MAX_DOC }), h(({ inst, me, req }) =>
  mo.attachDocument(inst, me, uuid(req), String(req.headers["x-file-name"] ?? ""), String(req.headers["content-type"] ?? "").split(";")[0], Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)), 201));
parentRouter.get("/fees/receipts/:id", fees, h(({ inst, me, req }) => fe.feeReceipt(inst, me, uuid(req))));
parentRouter.post("/fees/order", fees, h(({ inst, me, req }) => fe.payOrder(inst, me, req.body), 201));
parentRouter.post("/fees/verify", fees, h(({ inst, me, req }) => fe.payVerify(inst, me, req.body)));
parentRouter.post("/fees/concessions", fees, h(({ inst, me, req }) => fe.askConcession(inst, me, req.body), 201));

// ── requests ──
parentRouter.get("/requests", seen, h(({ inst, me, mods, req }) => sc.requests(inst, me, mods, child(req))));
parentRouter.post("/requests", h(({ inst, me, mods, req }) => sc.raise(inst, me, mods, req.body), 201));

// ── communication ──
parentRouter.get("/messages", talk, h(({ inst, me, req }) => sc.messages(inst, me, child(req))));
parentRouter.post("/messages", talk, h(({ inst, me, req }) => sc.sendMessage(inst, me, req.body), 201));
parentRouter.post("/messages/:id/read", talk, h(({ inst, me, req }) => sc.readMessage(inst, me, uuid(req))));
parentRouter.get("/ptm", talk, h(({ inst, me, req }) => sc.ptm(inst, me, child(req))));
parentRouter.post("/ptm", talk, h(({ inst, me, req }) => sc.bookSlot(inst, me, req.body), 201));
parentRouter.delete("/ptm/:id", talk, h(({ inst, me, req }) => sc.cancelSlot(inst, me, child(req), uuid(req))));
parentRouter.get("/notices", talk, h(({ inst, me, req }) => sc.notices(inst, me, child(req))));
parentRouter.post("/notices/diary/:id/seen", talk, h(({ inst, me, req }) => sc.seeDiary(inst, me, child(req), uuid(req))));

// ── canteen wallet ──
parentRouter.get("/wallet", fees, h(({ inst, me, req }) => li.wallet(inst, me, child(req))));
parentRouter.put("/wallet", fees, h(({ inst, me, req }) => li.saveWallet(inst, me, req.body)));
parentRouter.post("/wallet/order", fees, h(({ inst, me, req }) => li.topUpOrder(inst, me, req.body), 201));
parentRouter.post("/wallet/verify", fees, h(({ inst, me, req }) => li.topUpVerify(inst, me, req.body)));

// ── hostel: the child's bed, outings and complaints ──
const boarding = any("hostel");
parentRouter.get("/hostel", boarding, h(({ inst, me, req }) => li.hostel(inst, me, child(req))));
parentRouter.post("/hostel/complaints", boarding, h(({ inst, me, req }) => li.hostelComplaint(inst, me, req.body), 201));
parentRouter.post("/hostel/room-change", boarding, h(({ inst, me, req }) => li.hostelRoomChange(inst, me, req.body), 201));
parentRouter.post("/hostel/meal-rating", boarding, h(({ inst, me, req }) => li.messRating(inst, me, req.body), 201));

// ── gate passes the front office raises for a child ──
parentRouter.get("/gate-passes", seen, h(({ inst, me }) => gp.myGatePasses(inst, me)));
parentRouter.post("/gate-passes/:id/decision", h(({ inst, me, req }) => gp.decideGatePass(inst, me, String(req.params.id), req.body)));

// ── requests to the school offices ──
parentRouter.get("/office-requests", seen, h(({ inst, me }) => li.myOfficeRequests(inst, me)));
parentRouter.get("/office-requests/stops", transport, h(({ inst }) => li.transportStops(inst)));
parentRouter.post("/office-requests", h(({ inst, me, mods, req }) => {
  const need: Record<string, string[]> = { transport: ["transport"], hostel: ["hostel"], hostel_leave: ["hostel"], counselling: [], medication: ["health_welfare"], pickup: [] };
  const codes = need[String(req.body?.kind)] ?? [];
  if (codes.length && !codes.some((c) => mods.includes(c))) throw new HttpError(403, "Your school's plan does not include this feature.");
  return li.officeRequest(inst, me, req.body);
}, 201));
parentRouter.post("/office-requests/:id/document", express.raw({ type: ["application/pdf", "image/png", "image/jpeg"], limit: li.MAX_DOC }), h(({ inst, me, req }) =>
  li.attachPrescription(inst, me, uuid(req), String(req.headers["x-file-name"] ?? ""), String(req.headers["content-type"] ?? "").split(";")[0], Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)), 201));

// ── chat, surveys and notification choices ──
parentRouter.get("/chats", talk, h(({ inst, me }) => li.chats(inst, me)));
parentRouter.get("/chats/files", talk, h(({ inst, me }) => li.sharedFiles(inst, me)));
parentRouter.get("/chats/:id/messages", talk, h(({ inst, me, req }) => li.chatMessages(inst, me, uuid(req))));
parentRouter.post("/chats/messages", talk, h(({ inst, me, req }) => li.sendChat(inst, me, req.body), 201));
const polls = any("surveys");
parentRouter.get("/surveys", polls, h(({ inst, me }) => li.surveys(inst, me)));
parentRouter.get("/surveys/:id", polls, h(({ inst, me, req }) => li.surveyForm(inst, me, uuid(req))));
parentRouter.post("/surveys/:id", polls, h(({ inst, me, req }) => li.answerSurvey(inst, me, uuid(req), req.body), 201));
parentRouter.get("/notify-settings", talk, h(({ inst, me }) => li.notifySettings(inst, me)));
parentRouter.put("/notify-settings", talk, h(({ inst, me, req }) => li.saveNotifySettings(inst, me, req.body)));

// ── event replies ──
parentRouter.get("/school-events", events, h(({ inst, me, req }) => li.schoolEvents(inst, me, child(req))));
parentRouter.post("/school-events/reply", events, h(({ inst, me, req }) => li.replyEvent(inst, me, req.body)));
parentRouter.post("/school-events/volunteer", events, h(({ inst, me, req }) => li.volunteer(inst, me, req.body), 201));

// ── homework hand-in, school bus and health uploads; a file is sent as the raw body and checked from its first bytes ──
const fileBody = express.raw({ type: PRIVATE_TYPES, limit: MAX_PRIVATE_FILE });
const sent = (req: Request) => [String(req.headers["x-file-name"] ?? ""), String(req.headers["content-type"] ?? "").split(";")[0], Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)] as const;
parentRouter.get("/work", homework, h(({ inst, me, req }) => ca.work(inst, me, child(req))));
parentRouter.post("/work/done", homework, h(({ inst, me, req }) => ca.markDone(inst, me, req.body)));
parentRouter.post("/work/:kind/:id/file", homework, fileBody, h(({ inst, me, req }) => ca.handIn(inst, me, String(req.query.child ?? ""), String(req.params.kind), uuid(req), ...sent(req)), 201));
parentRouter.get("/bus", transport, h(({ inst, me, req }) => ca.bus(inst, me, child(req))));
parentRouter.put("/bus/alerts", transport, h(({ inst, me, req }) => ca.saveBusRules(inst, me, req.body)));
parentRouter.post("/health/updates", health, h(({ inst, me, req }) => ca.healthUpdate(inst, me, req.body), 201));
parentRouter.post("/health/updates/:id/file", health, fileBody, h(({ inst, me, req }) => ca.attachHealthFile(inst, me, uuid(req), ...sent(req)), 201));

// ── school life and care ──
parentRouter.get("/events", events, h(({ inst, me, mods }) => sc.events(inst, me, mods)));
parentRouter.get("/transport", transport, h(({ inst, me, req }) => sc.transport(inst, me, child(req))));
parentRouter.get("/health", health, seen, h(({ inst, me, req }) => sc.health(inst, me, child(req))));
parentRouter.post("/library/issues/:id/renew", library, h(({ inst, me, req }) => sc.renewBook(inst, me, child(req), uuid(req))));
parentRouter.get("/library", library, h(({ inst, me, req }) => sc.library(inst, me, child(req))));
parentRouter.get("/mess", mess, h(({ inst, me, req }) => sc.mess(inst, me, child(req))));

// ── the assistant: reads only this parent's children, changes nothing ──
const assistOn = any("school_assistant");
parentRouter.post("/assist/chat", assistOn, h(({ inst, me, mods, req }) => {
  const b = z.object({ messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().trim().min(1).max(4000) })).min(1).max(20), page: z.string().trim().max(200).optional(), guide: z.string().max(6000).optional() }).parse(req.body);
  if (b.messages[b.messages.length - 1].role !== "user") throw new HttpError(400, "Ask a question first.");
  return parentChat(b.messages, b.page, b.guide ?? "", inst, me, mods);
}));
parentRouter.post("/assist/transcribe", assistOn, express.raw({ type: "audio/*", limit: "2mb" }), h(({ me, req }) => {
  const mime = String(req.headers["content-type"] ?? "audio/webm").split(";")[0];
  if (!Buffer.isBuffer(req.body)) throw new HttpError(400, "Send the recording as audio.");
  return transcribeAudio(req.body, mime, me);
}));
