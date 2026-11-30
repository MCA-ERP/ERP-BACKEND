import { Request, Response, NextFunction } from "express";
import { supabaseAdmin } from "../../db/client";
import { isSensitiveWrite } from "../lib/health-privacy";

// secrets by any name containing them; identity, bank and statutory numbers by their exact field name
const SENSITIVE_KEYS = /pass(word)?|secret|token|api[_-]?key|^(pan|aadhaar|aadhaar_last4|bank_account|account_number|debit_account|ifsc|uan|esi_no|id_last4)$/i;

export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, SENSITIVE_KEYS.test(k) ? "[REDACTED]" : redact(v)])
    );
  }
  return value;
}

/**
 * Middleware that logs state-mutating requests (POST, PUT, PATCH, DELETE) to audit_logs
 */
export async function auditLogger(req: Request, res: Response, next: NextFunction): Promise<void> {
  const mutatingMethods = ["POST", "PUT", "PATCH", "DELETE"];
  
  const mutating = mutatingMethods.includes(req.method);

  // Intercept completion of request
  res.on("finish", async () => {
    // Only log successful operations
    const denied = res.statusCode === 401 || res.statusCode === 403;
    if ((mutating && res.statusCode >= 200 && res.statusCode < 300) || denied) {
      try {
        const actorId = req.user?.profileId || null;
        const actorEmail = req.user?.email || "anonymous";
        const ipAddress = req.ip || req.socket.remoteAddress || ""; // honours trust proxy; the raw header is spoofable
        const userAgent = req.headers["user-agent"] || "";

        await supabaseAdmin.from("audit_logs").insert({
          actor_id: actorId,
          actor_email: actorEmail,
          institution_id: req.user?.institutionId || null,
          action: `${denied ? `DENIED ${res.statusCode} ` : ""}${req.method} ${req.baseUrl}${req.path}`,
          entity_name: req.baseUrl.replace("/api/v1/", "") || "general",
          // never store uploaded audio, and never what was written into a health or counselling record
          new_data: req.body && !Buffer.isBuffer(req.body) && !isSensitiveWrite(req.originalUrl ?? `${req.baseUrl}${req.path}`, req.body) ? redact(req.body) : null,
          ip_address: ipAddress,
          user_agent: userAgent,
        });
      } catch (logErr) {
        // Audit logger failure should not break the response cycle
        console.error("Audit log recording failed:", logErr);
      }
    }
  });

  next();
}
