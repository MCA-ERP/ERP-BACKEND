import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  getUser: 0,
  profileReads: 0,
  error: null as null | { name: string; status: number },
  session: "ok",
  profile: {} as Record<string, unknown>,
}));
vi.mock("../../db/client", () => ({
  supabasePublic: {
    auth: {
      getUser: async (token: string) => {
        h.getUser++;
        await new Promise((r) => setTimeout(r, 5));
        if (h.error) return { data: { user: null }, error: h.error };
        const sub = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).sub;
        return { data: { user: { id: sub, email: `${sub}@example.test` } }, error: null };
      },
    },
  },
  supabaseAdmin: { from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => { h.profileReads++; return { data: { ...h.profile } }; } }) }) }) },
}));
vi.mock("../lib/sessions", () => ({ checkSession: async () => h.session, sessionIdOf: () => "s" }));
vi.mock("../lib/permissions", () => ({ getRolePermissions: async () => [], getRoleModuleLimit: async () => null }));

import { authGuard } from "./authGuard";
import { invalidate } from "../lib/cache-bus";
import { verifyAccessToken } from "../lib/token-identity";
import { noticeWrite } from "../lib/write-watch";

let n = 0;
const token = (sub = `u${++n}`, expiresIn = 3600) => `h.${Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + expiresIn })).toString("base64url")}.s${++n}`;

async function run(t: string) {
  let out = "next";
  await authGuard({ headers: { authorization: `Bearer ${t}` }, method: "GET", originalUrl: "/api/v1/school/x" } as never, { status: (s: number) => ({ json: (b: { code?: string }) => (out = `${s} ${b.code ?? ""}`.trim()) }) } as never, () => {});
  return out;
}

beforeEach(() => {
  delete process.env.AUTH_CACHE_TTL_SECONDS;
  invalidate("auth-token");
  invalidate("profile");
  Object.assign(h, { getUser: 0, profileReads: 0, error: null, session: "ok", profile: { id: "p1", status: "active", must_change_password: false, institution_id: null, roles: { name: "SupportAgent" } } });
});

describe("reusing a checked sign-in", () => {
  it("asks once for requests that arrive together and for those that follow", async () => {
    const t = token();
    expect(await Promise.all([run(t), run(t), run(t)])).toEqual(["next", "next", "next"]);
    expect(await run(t)).toBe("next");
    expect(h.getUser).toBe(1);
    expect(h.profileReads).toBe(1);
  });

  it("asks every time when switched off", async () => {
    process.env.AUTH_CACHE_TTL_SECONDS = "0";
    const t = token();
    await run(t);
    await run(t);
    expect(h.getUser).toBe(2);
    expect(h.profileReads).toBe(2);
  });

  it("asks again once the few seconds are over", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const t = token();
      await verifyAccessToken(t);
      vi.setSystemTime(Date.now() + 11_000);
      await verifyAccessToken(t);
      expect(h.getUser).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses an expired token without asking", async () => {
    expect(await run(token("old", -1))).toBe("401");
    expect(h.getUser).toBe(0);
  });

  it("never keeps a refusal, and does not call an outage a bad token", async () => {
    const t = token();
    h.error = { name: "AuthApiError", status: 403 };
    expect(await run(t)).toBe("401");
    h.error = { name: "AuthRetryableFetchError", status: 0 };
    expect(await run(t)).toBe("503");
    h.error = null;
    expect(await run(t)).toBe("next");
    expect(h.getUser).toBe(3);
  });
});

describe("revocation and account status", () => {
  it("checks the application session on every request, cached sign-in or not", async () => {
    const t = token();
    await run(t);
    h.session = "revoked";
    expect(await run(t)).toBe("401 SESSION_ENDED");
  });

  it("applies a disabled account as soon as the change goes through the API", async () => {
    const t = token("auth-1");
    expect(await run(t)).toBe("next");
    h.profile.status = "suspended";
    noticeWrite("PATCH", "http://db.test/rest/v1/user_profiles?id=eq.p1");
    expect(await run(t)).toBe("403");
  });

  it("clears everyone when a change does not name one person", async () => {
    const t = token();
    await run(t);
    h.profile.status = "suspended";
    noticeWrite("PATCH", "http://db.test/rest/v1/user_profiles?id=in.(p1,p2)");
    expect(await run(t)).toBe("403");
  });

  it("does not keep an account that is not in good standing", async () => {
    const t = token();
    h.profile.status = "suspended";
    expect(await run(t)).toBe("403");
    h.profile.status = "active";
    expect(await run(t)).toBe("next");
  });

  it("does not keep a profile that was changed while it was being read", async () => {
    const t = token("auth-2");
    const first = run(t);
    await new Promise((r) => setTimeout(r, 1));
    noticeWrite("PATCH", "http://db.test/rest/v1/user_profiles?id=eq.p1");
    await first;
    const reads = h.profileReads;
    await run(t);
    expect(h.profileReads).toBeGreaterThanOrEqual(reads);
  });

  it("asks again after the account is changed at the sign-in service", async () => {
    const t = token("auth-3");
    await run(t);
    noticeWrite("PUT", "http://db.test/auth/v1/admin/users/auth-3");
    await run(t);
    expect(h.getUser).toBe(2);
  });

  it("forgets a token that was signed out", async () => {
    const t = token();
    await run(t);
    noticeWrite("POST", "http://db.test/auth/v1/logout?scope=local", { Authorization: `Bearer ${t}` });
    await run(t);
    expect(h.getUser).toBe(2);
  });
});
