/**
 * Who an access token belongs to, as confirmed by the sign-in service.
 *
 * Every token is still checked by Supabase Auth (getUser), which also notices ended sessions and removed accounts.
 * A confirmed answer is then reused for a few seconds (AUTH_CACHE_TTL_SECONDS, default 10, at most 60; 0 keeps nothing,
 * though requests arriving at the same moment still share one check),
 * so the several calls one page makes cost one round trip. Refusals are never kept, an answer is never kept past the
 * token's own expiry, and the application's own checks (ended or idle session, account status) run on every request.
 */
import { createHash } from "node:crypto";
import { supabasePublic } from "../../db/client";
import { onInvalidate } from "./cache-bus";
import { TtlCache } from "./ttl-cache";

export interface AuthIdentity {
  id: string;
  email?: string;
  email_confirmed_at?: string;
}

export type Verification =
  | { ok: true; user: AuthIdentity }
  /** "unavailable": the sign-in service could not be asked, which says nothing about the token. */
  | { ok: false; reason: "invalid" | "unavailable" };

export function authCacheMs(): number {
  const raw = process.env.AUTH_CACHE_TTL_SECONDS;
  const seconds = raw === undefined || raw.trim() === "" ? 10 : Number(raw);
  return Number.isFinite(seconds) ? Math.min(60, Math.max(0, seconds)) * 1000 : 10_000;
}

/** The unverified claims of a token. Only good for refusing early and for limiting how long an answer is kept. */
export function tokenClaims(token: string): { sub?: string; exp?: number } | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const p = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as { sub?: unknown; exp?: unknown };
    return { sub: typeof p.sub === "string" ? p.sub : undefined, exp: typeof p.exp === "number" ? p.exp : undefined };
  } catch {
    return null;
  }
}

// keyed by a digest, so tokens themselves are not held in memory longer than a request
const cache = new TtlCache<Verification>();
const keyOf = (token: string) => createHash("sha256").update(token).digest("base64url");

onInvalidate("auth-token", (key) => (key ? cache.delete(key) : cache.clear()));
onInvalidate("auth-user", (id) => (id ? cache.deleteWhere((v) => v.ok && v.user.id === id) : cache.clear()));

/** The cache key of a token, for telling other instances to forget it without sending the token. */
export const tokenKey = keyOf;

export function isVerified(token: string): boolean {
  return cache.has(keyOf(token));
}

export async function verifyAccessToken(token: string): Promise<Verification> {
  const exp = tokenClaims(token)?.exp;
  // an expired token cannot become valid again: no need to ask
  if (exp !== undefined && exp * 1000 <= Date.now()) return { ok: false, reason: "invalid" };

  return cache.get(
    keyOf(token),
    async (): Promise<Verification> => {
      const { data, error } = await supabasePublic.auth.getUser(token);
      if (error || !data.user) {
        const status = (error as { status?: number } | null)?.status;
        const unavailable = !!error && (error.name === "AuthRetryableFetchError" || status === 429 || (status ?? 0) >= 500);
        return { ok: false, reason: unavailable ? "unavailable" : "invalid" };
      }
      return { ok: true, user: { id: data.user.id, email: data.user.email, email_confirmed_at: data.user.email_confirmed_at } };
    },
    (v) => (v.ok && exp !== undefined ? Math.min(authCacheMs(), exp * 1000 - Date.now()) : 0)
  );
}
