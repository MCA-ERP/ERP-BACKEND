import { Router, Request, Response } from "express";
import { z } from "zod";
import { authGuard } from "../../middleware/authGuard";
import { sendError } from "../../lib/http-error";
import * as kb from "../admin/support-mgmt.service";

/**
 * The Help Centre of every portal. The articles are written by the My Class Assist team and hold no school's data; which
 * ones a person reads comes from their own role, never from the request.
 */
export const helpRouter = Router();
helpRouter.use(authGuard);

const run = (fn: (req: Request, audience: kb.Audience | null) => Promise<unknown>) => async (req: Request, res: Response) => {
  try {
    res.json(await fn(req, kb.audienceOf(req.user?.role)));
  } catch (err) {
    sendError(res, err, "Request failed");
  }
};
const uuid = (req: Request) => z.string().uuid("Invalid id.").parse(req.params.id);

helpRouter.get("/articles", run(async (req, audience) => ({ items: await kb.listKbFor(audience, req.query) })));
helpRouter.post("/articles/:id/view", run(async (req, audience) => {
  const id = uuid(req);
  await kb.mustBeFor(audience, id);
  return kb.viewKb(id);
}));
helpRouter.post("/articles/:id/vote", run(async (req, audience) => {
  const id = uuid(req);
  const { helpful } = z.object({ helpful: z.boolean() }).parse(req.body);
  await kb.mustBeFor(audience, id);
  return kb.voteKb(id, helpful);
}));
