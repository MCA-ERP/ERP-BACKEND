import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { requireRoles } from "../../middleware/rbacGuard";
import * as g from "./edu-groups.service";

/** Education groups: which schools belong together and who may see them. Super Administrators only. */
export const eduGroupsRouter = Router();
// no role is listed, so only SuperAdmin passes
eduGroupsRouter.use(requireRoles());

const h = (fn: (req: Request) => Promise<unknown>, status = 200) => (req: Request, res: Response, next: NextFunction) => fn(req).then((body) => res.status(status).json(body)).catch(next);
const uuid = (req: Request, name = "id") => z.string().uuid("Invalid id.").parse(req.params[name]);

eduGroupsRouter.get("/", h(() => g.list()));
eduGroupsRouter.post("/", h((req) => g.createGroup(req.body, req.user?.profileId), 201));
eduGroupsRouter.patch("/:id", h((req) => g.updateGroup(uuid(req), req.body)));
eduGroupsRouter.post("/:id/entities", h((req) => g.addEntity(uuid(req), req.body), 201));
eduGroupsRouter.delete("/:id/entities/:entity", h((req) => g.removeEntity(uuid(req), uuid(req, "entity"))));
eduGroupsRouter.post("/:id/schools", h((req) => g.saveSchool(uuid(req), req.body), 201));
eduGroupsRouter.delete("/:id/schools/:school", h((req) => g.removeSchool(uuid(req), uuid(req, "school"))));
eduGroupsRouter.post("/:id/members", h((req) => g.addMember(uuid(req), req.body, req.user?.role), 201));
eduGroupsRouter.delete("/:id/members/:member", h((req) => g.removeMember(uuid(req), uuid(req, "member"), req.user?.profileId)));
eduGroupsRouter.post("/:id/policies", h((req) => g.addPolicy(uuid(req), req.body), 201));
eduGroupsRouter.delete("/:id/policies/:policy", h((req) => g.removePolicy(uuid(req), uuid(req, "policy"))));
