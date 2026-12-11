/**
 * Watches the calls the API makes to Supabase and drops cached sign-in data as soon as a change succeeds, wherever in
 * the code the change was made: a disabled account, a new role or a signed-out token takes effect at once.
 */
import { createHash } from "node:crypto";
import { invalidate } from "./cache-bus";
import { TABLE_TAG } from "./school-cache";

const eq = (url: URL, column: string) => {
  const v = url.searchParams.get(column);
  return v?.startsWith("eq.") ? v.slice(3) : undefined;
};

export function noticeWrite(method: string, address: string, headers?: unknown): void {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return;
  const url = new URL(address);
  const rest = url.pathname.match(/\/rest\/v1\/([^/]+)$/)?.[1];
  // one row when the change names it, every cached profile otherwise
  // a short-lived copy of a school's records is dropped on every server
  if (rest && Object.hasOwn(TABLE_TAG, rest)) invalidate("school-data", TABLE_TAG[rest]);
  if (rest === "user_profiles") invalidate("profile", eq(url, "id") ?? eq(url, "auth_user_id"));
  else if (rest === "roles") invalidate("profile");
  const admin = url.pathname.match(/\/auth\/v1\/admin\/users\/([^/]+)/)?.[1];
  if (admin) invalidate("auth-user", admin);
  if (url.pathname.endsWith("/auth/v1/logout")) {
    const token = new Headers((headers ?? {}) as Record<string, string>).get("authorization")?.replace(/^Bearer\s+/i, "");
    // "global" and "others" end more than this one token
    if (url.searchParams.get("scope") !== "local" || !token) invalidate("auth-token");
    else invalidate("auth-token", createHash("sha256").update(token).digest("base64url"));
  }
}

export function watchingFetch(inner: typeof fetch = (...a) => fetch(...a)): typeof fetch {
  return async (input, init) => {
    const response = await inner(input, init);
    if (response.ok) {
      try {
        const request = typeof input === "object" && "url" in input ? input : null;
        noticeWrite((init?.method ?? request?.method ?? "GET").toUpperCase(), request ? request.url : String(input), init?.headers ?? request?.headers);
      } catch (err) {
        console.error("Cache not cleared after a change:", err instanceof Error ? err.message : err);
      }
    }
    return response;
  };
}
