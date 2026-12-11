import type { NextFunction, Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { blank } from "./monitor";

/**
 * One log line per event, as JSON, so a hosting service can search and alert on it (level, time, message, request id).
 * Every existing console call becomes structured without being rewritten. Anything that looks like an email, a number
 * or a quoted value is blanked, so student and health details never reach the log. In development lines stay readable.
 */
const json = () => process.env.LOG_FORMAT === "json" || (process.env.NODE_ENV === "production" && process.env.LOG_FORMAT !== "text");

let installed = false;
export function installStructuredLogging(): void {
  if (installed || !json()) return;
  installed = true;
  const emit = (level: "info" | "warn" | "error") => (...args: unknown[]) => {
    const text = args.map((a) => (a instanceof Error ? `${a.message}${a.stack ? "\n" + a.stack.split("\n").slice(1, 4).join("\n") : ""}` : typeof a === "string" ? a : safeJson(a))).join(" ");
    const line = JSON.stringify({ level, time: new Date().toISOString(), msg: blank(text).slice(0, 2000) });
    (level === "error" ? process.stderr : process.stdout).write(line + "\n");
  };
  console.log = emit("info");
  console.info = emit("info");
  console.warn = emit("warn");
  console.error = emit("error");
}

function safeJson(v: unknown): string { try { return JSON.stringify(v); } catch { return String(v); } }

/** One access line per request: id, method, path (no query string), status and time. The id is sent back so a report can be traced. */
export function accessLog(req: Request, res: Response, next: NextFunction): void {
  if (req.path === "/health") return next();
  const id = (typeof req.headers["x-request-id"] === "string" && /^[\w-]{8,64}$/.test(req.headers["x-request-id"] as string)) ? (req.headers["x-request-id"] as string) : randomUUID();
  res.setHeader("X-Request-Id", id);
  const t = process.hrtime.bigint();
  res.on("finish", () => {
    if (!json()) return;
    const ms = Number((process.hrtime.bigint() - t) / 1_000_000n);
    const line = { level: res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info", time: new Date().toISOString(), req: id, method: req.method, path: req.baseUrl + req.path, status: res.statusCode, ms };
    process.stdout.write(JSON.stringify(line) + "\n");
  });
  next();
}
