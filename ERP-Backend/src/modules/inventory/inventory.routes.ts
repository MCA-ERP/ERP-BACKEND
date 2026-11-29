import express, { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { authGuard } from "../../middleware/authGuard";
import { requireRoles } from "../../middleware/rbacGuard";
import { requireInstitutionId } from "../../lib/tenant";
import { HttpError, sendError } from "../../lib/http-error";
import * as s from "./inventory.service";
import * as shop from "./store.service";
import * as am from "./assets.service";
import * as iv from "../school/inv.service";
import * as iv2 from "../school/inv2.service";
import { inventoryChat } from "./inventory-assist";
import { transcribe as transcribeAudio } from "../admin/assist.service";
import * as t from "../teacher/teacher.service";
import * as m from "../teacher/teacher-me.service";

/**
 * The Inventory & Assets portal. Only the Store & Assets In-charge gets in; every handler works on the signed-in
 * person's own school. The records are the School Admin inventory module's own. A purchase or request above the
 * school's limit is decided by the Principal, supplier bills are paid by Fee & Finance and stock corrections are the
 * School Admin's: none of those has a route here.
 */
export const inventoryRouter = Router();

export const STORE_ROLES = ["StoreIncharge"];
inventoryRouter.use(authGuard);
inventoryRouter.use(requireRoles(...STORE_ROLES));
// the portal is the school's Inventory module; without it in the plan there is nothing here to open
inventoryRouter.use((req: Request, res: Response, next: NextFunction) => {
  const u = req.user;
  if (!u || u.role === "SuperAdmin" || (u.modules ?? []).includes("inventory")) return next();
  res.status(403).json({ error: "Your school's plan does not include Inventory. Ask your administrator to add the module.", code: "MODULE_NOT_IN_PLAN" });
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

// ── dashboard, the sidebar badge, the bell, search and settings ──
inventoryRouter.get("/me", h(({ inst, me }) => s.me(inst, me)));
inventoryRouter.get("/dashboard", h(({ inst }) => s.dashboard(inst)));
inventoryRouter.get("/notifications", h(({ inst, me }) => s.notifications(inst, me)));
inventoryRouter.post("/notifications/read", h(({ inst, me, req }) => s.markRead(inst, me, req.body)));
inventoryRouter.get("/search", h(({ inst, req }) => s.search(inst, req.query.q)));
inventoryRouter.get("/settings", h(({ inst }) => s.settingsView(inst)));
inventoryRouter.post("/settings/request", h(({ inst, me, req }) => s.requestChange(inst, me, req.body), 201));

// ── staff exit clearance (blocks HR's final settlement until cleared) ──
inventoryRouter.get("/exit-clearance", any("hr_payroll"), h(({ inst }) => s.clearance(inst)));
inventoryRouter.post("/exit-clearance/:id", any("hr_payroll"), h(({ inst, me, req }) => s.markCleared(inst, me, uuid(req))));

// ── stock ──
inventoryRouter.get("/stock", h(({ inst }) => s.stock(inst)));
inventoryRouter.post("/stock/items", h(({ inst, req }) => s.addItem(inst, req.body), 201));
inventoryRouter.get("/stock/items/:id/card", h(({ inst, req }) => s.stockCard(inst, uuid(req))));
inventoryRouter.post("/stock/issue", h(({ inst, req }) => s.issue(inst, req.body), 201));
inventoryRouter.get("/stock/movements", h(({ inst }) => s.movements(inst)));

// ── suppliers and vendor management ──
inventoryRouter.get("/suppliers", h(({ inst }) => s.suppliers(inst)));
inventoryRouter.post("/suppliers", h(({ inst, req }) => iv.addSupplier(inst, req.body), 201));
inventoryRouter.patch("/suppliers/:id", h(({ inst, req }) => iv.setSupplier(inst, uuid(req), req.body)));
// a changed bank account goes back to "Pending" until it is checked again
inventoryRouter.put("/suppliers/:id/details", h(({ inst, req }) => iv2.saveVendor(inst, uuid(req), req.body)));
inventoryRouter.post("/suppliers/:id/action", h(({ inst, req }) => iv2.vendorAction(inst, uuid(req), req.body)));
inventoryRouter.get("/suppliers/scorecards", h(({ inst }) => s.scorecards(inst)));

// ── purchases: requests, orders, quotations and invoice matching ──
inventoryRouter.get("/purchases/requests", h(({ inst }) => s.requests(inst)));
inventoryRouter.post("/purchases/requests", h(({ inst, me, req }) => s.requestStock(inst, me, req.body), 201));
inventoryRouter.patch("/purchases/requests/:id", h(({ inst, req }) => s.decideRequest(inst, uuid(req), req.body)));
inventoryRouter.get("/purchases/orders", h(({ inst }) => s.orders(inst)));
inventoryRouter.post("/purchases/orders", h(({ inst, req }) => s.createOrder(inst, req.body), 201));
inventoryRouter.post("/purchases/orders/:id/send", h(({ inst, req }) => s.sendOrder(inst, uuid(req))));
inventoryRouter.get("/purchases/quotations", h(({ inst }) => iv2.rfqs(inst)));
inventoryRouter.post("/purchases/quotations", h(({ inst, req }) => iv2.addRfq(inst, req.body), 201));
inventoryRouter.post("/purchases/quotes", h(({ inst, req }) => iv2.addQuote(inst, req.body), 201));
inventoryRouter.post("/purchases/quotations/:id/award", h(({ inst, req }) => s.award(inst, uuid(req), req.body)));
inventoryRouter.get("/purchases/matching", h(({ inst }) => s.matching(inst)));
inventoryRouter.post("/purchases/matching", h(({ inst, req }) => iv2.addBill(inst, req.body), 201));
inventoryRouter.post("/purchases/matching/:id", h(({ inst, me, req }) => s.decideMatch(inst, me, uuid(req), req.body)));

// ── goods receipt: what arrives goes into stock (or the asset register) and its bill goes to Fee & Finance ──
inventoryRouter.get("/receipts", h(({ inst }) => s.receipts(inst)));
inventoryRouter.post("/receipts", h(({ inst, me, req }) => s.receive(inst, me, req.body), 201));
inventoryRouter.post("/receipts/:id/bill", h(({ inst, me, req }) => s.sendBill(inst, me, uuid(req)), 201));

// ── assets, allocation, maintenance and service contracts; repair and contract costs go to Fee & Finance ──
inventoryRouter.get("/assets", h(({ inst }) => am.assets(inst)));
inventoryRouter.post("/assets", h(({ inst, me, req }) => am.addAsset(inst, me, req.body), 201));
inventoryRouter.post("/assets/:id/allocate", h(({ inst, me, req }) => am.allocate(inst, me, uuid(req), req.body)));
inventoryRouter.get("/assets/moves", h(({ inst }) => am.moveHistory(inst)));
inventoryRouter.get("/maintenance", h(({ inst }) => am.upkeep(inst)));
inventoryRouter.post("/maintenance/repairs", h(({ inst, me, req }) => am.addRepair(inst, me, req.body), 201));
inventoryRouter.post("/maintenance/repairs/:id/assign", h(({ inst, req }) => am.assignRepair(inst, uuid(req), req.body)));
inventoryRouter.post("/maintenance/repairs/:id/close", h(({ inst, me, req }) => am.closeRepair(inst, me, uuid(req), req.body)));
inventoryRouter.post("/maintenance/tickets/:id", h(({ inst, me, req }) => am.takeTicket(inst, me, uuid(req), req.body), 201));
inventoryRouter.post("/maintenance/services", h(({ inst, req }) => am.addService(inst, req.body), 201));
inventoryRouter.post("/maintenance/services/:id/done", h(({ inst, req }) => am.finishService(inst, uuid(req))));
inventoryRouter.get("/contracts", h(({ inst }) => am.contracts(inst)));
inventoryRouter.post("/contracts", h(({ inst, me, req }) => am.addContract(inst, me, req.body), 201));
inventoryRouter.post("/contracts/:id/renew", h(({ inst, me, req }) => am.renewContract(inst, me, uuid(req), req.body), 201));

// ── school store: uniforms, kits, counter bills, returns and parent orders ──
inventoryRouter.get("/store/uniforms", h(({ inst }) => shop.uniforms(inst)));
inventoryRouter.post("/store/reorder", h(({ inst, me }) => t.whoAmI(inst, me).then((w) => shop.reorderLowSizes(inst, w.name)), 201));
inventoryRouter.patch("/store/items/:id", h(({ inst, req }) => shop.updateShopItem(inst, uuid(req), req.body)));
inventoryRouter.get("/store/kits", h(({ inst }) => shop.kits(inst)));
inventoryRouter.get("/store/counter", h(({ inst }) => shop.counter(inst)));
inventoryRouter.post("/store/sales", h(({ inst, req }) => shop.sell(inst, req.body), 201));
inventoryRouter.get("/store/sales", h(({ inst }) => shop.sales(inst)));
inventoryRouter.post("/store/bills/:id/return", h(({ inst, me, req }) => shop.takeBack(inst, me, uuid(req), req.body), 201));
inventoryRouter.get("/store/orders", h(({ inst }) => shop.parentOrders(inst)));
inventoryRouter.post("/store/orders/:id/ready", h(({ inst, req }) => shop.markReady(inst, uuid(req))));
inventoryRouter.post("/store/orders/:id/collect", h(({ inst, req }) => shop.handOver(inst, uuid(req))));

// ── reports ──
inventoryRouter.get("/reports", h(({ inst }) => s.reports(inst)));

// ── staff self-service shared with the other staff portals (the same screens call these paths) ──
inventoryRouter.get("/help/categories", h(({ inst }) => t.helpCategories(inst)));
inventoryRouter.get("/help/tickets", h(({ inst, me }) => t.myTickets(inst, me)));
inventoryRouter.post("/help/tickets", h(({ inst, me, req }) => t.raiseTicket(inst, me, req.body, "Staff"), 201));
inventoryRouter.post("/help/tickets/:id/rate", h(({ inst, me, req }) => t.rateTicket(inst, me, uuid(req), req.body)));
inventoryRouter.get("/calendar", h(({ inst, me, req }) => {
  const r = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(req.query);
  return t.calendar(inst, me, r.from, r.to);
}));
inventoryRouter.get("/payslips", self, h(({ inst, me, req }) => m.payslips(inst, me, typeof req.query.month === "string" ? req.query.month : undefined)));
inventoryRouter.get("/claims", self, h(({ inst, me }) => m.claims(inst, me)));
inventoryRouter.post("/claims", self, h(({ inst, me, req }) => m.submitClaim(inst, me, req.body), 201));

// ── assistant (store and asset records only) ──
inventoryRouter.post("/assist/chat", any("school_assistant"), h(({ inst, me, req }) => {
  const b = z.object({ messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().trim().min(1).max(4000) })).min(1).max(20), page: z.string().trim().max(200).optional(), guide: z.string().max(6000).optional() }).parse(req.body);
  if (b.messages[b.messages.length - 1].role !== "user") throw new HttpError(400, "Ask a question first.");
  return inventoryChat(b.messages, b.page, b.guide ?? "", inst, me, req.user?.roleDisplayName ?? "");
}));
inventoryRouter.post("/assist/transcribe", any("school_assistant"), express.raw({ type: "audio/*", limit: "2mb" }), h(({ me, req }) => {
  const mime = String(req.headers["content-type"] ?? "audio/webm").split(";")[0];
  if (!Buffer.isBuffer(req.body)) throw new HttpError(400, "Send the recording as audio.");
  return transcribeAudio(req.body, mime, me);
}));
