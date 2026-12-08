import type { CorsOptions } from "cors";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { instanceCount } from "../lib/instances";
import { SharedStore } from "../lib/shared-state";
import { isVerified, tokenClaims, verifyAccessToken } from "../lib/token-identity";

const isProduction = process.env.NODE_ENV === "production";

/** Origins allowed to call the API from a browser: CORS_ORIGIN (comma separated), plus localhost when developing. */
export function allowedOrigins(): string[] {
  const configured = (process.env.CORS_ORIGIN || "")
    .split(",")
    .map((o) => o.trim().replace(/\/$/, ""))
    .filter(Boolean);
  const dev = isProduction ? [] : ["http://localhost:3000", "http://127.0.0.1:3000", "http://admin.localhost:3000", "http://erp.localhost:3000"];
  return Array.from(new Set([...configured, ...dev]));
}

export const corsOptions: CorsOptions = {
  origin(origin, callback) {
    // no Origin header: server-to-server calls such as payment webhooks, curl, health checks
    if (!origin) return callback(null, true);
    // development: any port of localhost, 127.0.0.1 or *.localhost (a second dev server often lands on 3001)
    const local = !isProduction && /^https?:\/\/(localhost|127\.0\.0\.1|[a-z0-9-]+\.localhost)(:\d+)?$/i.test(origin);
    callback(null, local || allowedOrigins().includes(origin));
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  // x-doc-type and x-file-name describe a document sent as the raw body (applicant documents, concession proof)
  allowedHeaders: ["Content-Type", "Authorization", "x-doc-type", "x-file-name"],
  maxAge: 600,
};

/** Standard hardening headers. This is a JSON API, so the page-oriented defaults are deliberately strict. */
export const securityHeaders = helmet({
  // the public CMS and branding endpoints are fetched by the marketing website (CORS still applies)
  crossOriginResourcePolicy: { policy: "cross-origin" },
  hsts: isProduction ? { maxAge: 15_552_000, includeSubDomains: true } : false,
});

const perMinute = (name: string, fallback: number) => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};

/** Counts are shared between instances (see lib/shared-state). */
const limiter = (name: string, windowMs: number, max: number, message: string, extra: Partial<Parameters<typeof rateLimit>[0]> = {}) =>
  rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: message },
    store: new SharedStore(name),
    ...extra,
  });

const SLOW_DOWN = "Too many requests. Please slow down.";
/** Signed in: for each person. */
const USER_LIMIT = perMinute("API_USER_LIMIT_PER_MINUTE", 300);
/** Not signed in, or with a token that does not check out: for each address. */
const ANON_LIMIT = perMinute("API_ANON_LIMIT_PER_MINUTE", 300);
/** Everything from one address, signed in or not. A whole school can share one, so this only stops floods. */
const ADDRESS_LIMIT = perMinute("API_IP_LIMIT_PER_MINUTE", 12_000);

// tokens from each address that failed the check this minute
let rejected = new Map<string, number>();
setInterval(() => { rejected = new Map(); }, 60_000).unref();

/**
 * Finds out who is calling, so signed-in people are limited one by one. A token counts only once the sign-in service
 * has confirmed it (its claims alone could be made up). An address that keeps sending bad tokens stops being asked
 * about new ones, and is held to the anonymous limit.
 */
export async function identifyCaller(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const token = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  const claims = token ? tokenClaims(token) : null;
  if (!token || !claims?.sub || !claims.exp || claims.exp * 1000 <= Date.now()) return next();
  const address = req.ip ?? "";
  if (!isVerified(token) && (rejected.get(address) ?? 0) >= Math.ceil(ANON_LIMIT / instanceCount())) return next();
  try {
    const result = await verifyAccessToken(token);
    req.verification = { token, result };
    if (!result.ok && result.reason === "invalid") rejected.set(address, (rejected.get(address) ?? 0) + 1);
  } catch {
    // the sign-in check on the route reports what went wrong
  }
  next();
}

const signedInAs = (req: Request) => (req.verification?.result.ok ? req.verification.result.user.id : null);

/** Everything under /api. Generous: a dashboard page makes several calls. */
export const apiLimiter: RequestHandler[] = [
  limiter("address", 60_000, ADDRESS_LIMIT, SLOW_DOWN),
  identifyCaller,
  limiter("anonymous", 60_000, ANON_LIMIT, SLOW_DOWN, { skip: (req) => signedInAs(req) !== null }),
  limiter("user", 60_000, USER_LIMIT, SLOW_DOWN, { skip: (req) => signedInAs(req) === null, keyGenerator: (req) => signedInAs(req)! }),
];
/**
 * Failed sign-in attempts from one address. A whole school can share an address, so signing in correctly does not use up
 * the allowance. A request that sent a one-time code still counts, so codes cannot be asked for without limit.
 */
export const loginLimiter = limiter("login", 15 * 60_000, 30, "Too many sign-in attempts. Try again in a few minutes.", {
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => res.statusCode < 400 && !res.locals.codeSent,
});
/** Unauthenticated, enumerable endpoints (school code lookup, public CMS). */
export const publicLimiter = limiter("public", 60_000, 60, "Too many requests. Please slow down.");
/** A school asking to join from the public website. */
export const applicationLimiter = limiter("application", 60 * 60_000, 5, "Too many applications from this address. Please try again later.");

/** Partner API (API-key authenticated). The limit is the platform's "Rate limit" setting. */
export const partnerLimiter = rateLimit({
  windowMs: 60_000,
  max: async () => {
    try {
      const { getSetting } = await import("../modules/admin/settings.service");
      return await getSetting<number>("app.rate_limit_per_minute", 120);
    } catch {
      return 120;
    }
  },
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: SLOW_DOWN },
  store: new SharedStore("partner"),
});
/** Payment gateway webhooks. */
export const webhookLimiter = limiter("webhook", 60_000, 120, "Too many requests.");

/** A family creating an Applicant account from the public sign-up page. */
export const applicantSignupLimiter = limiter("applicant-signup", 60 * 60_000, 10, "Too many sign-ups from this address. Please try again later.");
/** A signed-in family linking an application number to its account: the number and mobile are a guess surface, so keep it slow. */
export const applicantLinkLimiter = limiter("applicant-link", 15 * 60_000, 10, "Too many attempts. Please try again in a few minutes.");
