import { beforeEach, describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({ calls: [] as string[], blockedAddress: false, passwordOk: true, schoolStatus: "Active", maintenance: false, platform: false }));

vi.mock("../../../db/client", () => {
  const table = (name: string) => {
    let op = "read";
    const chain: Record<string, unknown> = {};
    const done = () => {
      seen.calls.push(`${op} ${name}`);
      const data = name === "user_profiles" && op === "read" ? { id: "p1", status: "active", institution_id: seen.platform ? null : "s1", failed_login_count: 0, locked_until: null, role_id: "r1", otp_enabled: false, first_name: "A", last_name: "B", roles: { name: seen.platform ? "SuperAdmin" : "Faculty" } } : null;
      return Promise.resolve({ data, error: null });
    };
    for (const m of ["select", "eq"]) chain[m] = () => chain;
    for (const m of ["insert", "update", "upsert"]) chain[m] = () => ((op = m), chain);
    chain.maybeSingle = done;
    chain.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => done().then(ok, bad);
    return chain;
  };
  const session = { access_token: `x.${Buffer.from(JSON.stringify({ session_id: "11111111-1111-1111-1111-111111111111" })).toString("base64url")}.y`, refresh_token: "r", expires_at: 1 };
  return {
    supabaseAdmin: { from: table, auth: { admin: { signOut: async () => ({}) } } },
    supabasePublic: {
      auth: {
        signInWithPassword: async () => {
          seen.calls.push("password check");
          return seen.passwordOk ? { data: { session, user: { id: "u1", email: "a@b.test" } }, error: null } : { data: {}, error: { message: "Invalid login credentials" } };
        },
        signOut: async () => ({}),
      },
    },
  };
});
vi.mock("../admin/security.service", () => ({ isIpBlocked: async () => seen.blockedAddress }));
vi.mock("../admin/settings.service", () => ({ getSetting: async (_k: string, fallback: unknown) => fallback }));
vi.mock("../../lib/maintenance", () => ({ maintenanceState: async () => ({ active: seen.maintenance, message: "Back soon." }) }));
vi.mock("../../lib/entitlements", () => ({ getEntitlements: async () => ({ status: seen.schoolStatus, modules: [] }) }));

import { loginUser } from "./auth.service";
import { signInAddressOf, type SignInAddress } from "./sign-in-address";

const signIn = () => loginUser({ email: "a@b.test", password: "Test-only-value-1" }, { ip: "203.0.113.9", userAgent: "test" });

beforeEach(() => Object.assign(seen, { calls: [], blockedAddress: false, passwordOk: true, schoolStatus: "Active", maintenance: false, platform: false }));

describe("signing in", () => {
  it("has recorded the session, the sign-in and the reset count before handing out the session", async () => {
    const result = await signIn();
    expect(result).toHaveProperty("token");
    expect(seen.calls).toEqual(expect.arrayContaining(["update user_profiles", "upsert user_sessions", "insert login_events"]));
  });

  it("never checks the password from a blocked address", async () => {
    seen.blockedAddress = true;
    await expect(signIn()).rejects.toMatchObject({ status: 403 });
    expect(seen.calls).not.toContain("password check");
  });

  it("counts a wrong password against the account and starts no session", async () => {
    seen.passwordOk = false;
    await expect(signIn()).rejects.toMatchObject({ status: 401 });
    expect(seen.calls).toContain("update user_profiles");
    expect(seen.calls).not.toContain("upsert user_sessions");
  });

  it("refuses a suspended school and a school under maintenance", async () => {
    seen.schoolStatus = "Suspended";
    await expect(signIn()).rejects.toMatchObject({ status: 403 });
    seen.schoolStatus = "Active";
    seen.maintenance = true;
    await expect(signIn()).rejects.toMatchObject({ status: 503 });
    expect(seen.calls).not.toContain("upsert user_sessions");
  });
});

describe("signing in at the wrong address", () => {
  const at = (address: SignInAddress) => loginUser({ email: "a@b.test", password: "Test-only-value-1" }, { ip: "203.0.113.9", userAgent: "test", address });

  it("knows each address", () => {
    expect(signInAddressOf("https://admin.example.in")).toBe("admin");
    expect(signInAddressOf("https://erp.example.in")).toBe("erp");
    expect(signInAddressOf("https://example.vercel.app")).toBeNull();
    expect(signInAddressOf(undefined)).toBeNull();
  });

  it.each([[true, "erp"], [false, "admin"]] as const)("answers like a wrong password (platform team: %s, at %s)", async (platform, address) => {
    seen.platform = platform;
    await expect(at(address)).rejects.toMatchObject({ status: 401, message: "Invalid email or password." });
    expect(seen.calls).not.toContain("upsert user_sessions");
    expect(seen.calls).not.toContain("update user_profiles"); // not counted towards a lock
  });

  it.each([[true, "admin"], [false, "erp"]] as const)("lets people in at their own address (platform team: %s, at %s)", async (platform, address) => {
    seen.platform = platform;
    await expect(at(address)).resolves.toBeDefined();
  });
});
