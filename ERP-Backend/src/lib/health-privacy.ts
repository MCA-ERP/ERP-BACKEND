import type { NextFunction, Request, Response } from "express";
import { supabaseAdmin } from "../../db/client";

/**
 * Children's health and counselling records (DPDP). Two rules the whole server follows:
 *  - the audit trail records who changed or opened them, never what was written;
 *  - every successful read of them is recorded.
 */
const SENSITIVE = /^\/api\/v1\/(health-desk|school\/health|school\/parents-mgmt\/requests|parent\/(health|requests|office-requests))(\/|$)/i;
export const isSensitivePath = (url: string) => SENSITIVE.test(url.split("?")[0] ?? "");
/** Also the older "Student Health" records, which share their address with the school's other student records. */
export const isSensitiveWrite = (url: string, body: unknown) => isSensitivePath(url) || (/^\/api\/v1\/school\/students-mgmt\/records/i.test(url) && ["medical", "incident"].includes(String((body as { kind?: unknown } | null)?.kind)));

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** Records one look at a health record: the person, the address (ids only, no search words) and the record's id. */
export function auditRead(area: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "GET") return next();
    // taken now: routers rewrite the address while the request is handled
    const path = `${req.baseUrl}${req.path}`;
    res.on("finish", () => {
      if (res.statusCode >= 300 || !req.user) return;
      void Promise.resolve(supabaseAdmin.from("audit_logs").insert({
        actor_id: req.user.profileId || null, actor_email: req.user.email || "unknown", institution_id: req.user.institutionId || null,
        action: `VIEW ${path}`.slice(0, 100), entity_name: area, entity_id: UUID.exec(path)?.[0] ?? null,
        ip_address: req.ip || req.socket?.remoteAddress || "", user_agent: String(req.headers["user-agent"] ?? ""),
      })).catch((err: unknown) => console.error("Health read audit failed:", err instanceof Error ? err.message : err));
    });
    next();
  };
}
