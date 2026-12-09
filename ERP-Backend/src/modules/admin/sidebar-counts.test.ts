import { describe, expect, it, vi } from "vitest";

const asked: string[] = [];
vi.mock("../../../db/client", () => {
  const COUNTS: Record<string, number> = { platform_school_overview: 3, support_tickets: 7 };
  const query = (table: string) => {
    const q: Record<string, unknown> = {};
    for (const name of ["select", "eq", "in", "gte", "lte", "order", "limit", "is", "not", "lt", "gt", "neq"]) q[name] = () => q;
    q.then = (done: (v: unknown) => unknown) => Promise.resolve({ data: [], count: COUNTS[table] ?? 0, error: null }).then(done);
    return q;
  };
  return { supabaseAdmin: { from: (table: string) => (asked.push(table), query(table)), rpc: async () => ({ data: [], error: null }) } };
});
vi.mock("./security.service", () => ({ clientIp: () => "203.0.113.5", isIpAllowed: async () => true, isIpBlocked: async () => false }));
vi.mock("./security-mgmt.service", () => ({ listAlerts: async () => [{ id: "x", severity: "High", title: "t", detail: "d", when: "2026-01-01" }] }));

import { sidebarCounts } from "./dashboard.service";
import { adminAccess } from "./admin.access";

describe("platform sidebar numbers", () => {
  it("counts only the areas the person may open", async () => {
    asked.length = 0;
    expect(await sidebarCounts((area) => area === "support")).toEqual({ schools_pending: 0, support_open: 7, alerts_open: 0 });
    expect(asked).toEqual(["support_tickets"]);
  });

  it("works the alert number out once and then reuses it", async () => {
    asked.length = 0;
    expect(await sidebarCounts(() => true)).toEqual({ schools_pending: 3, support_open: 7, alerts_open: 1 });
    expect(asked.length).toBeGreaterThan(3);
    asked.length = 0;
    expect((await sidebarCounts(() => true)).alerts_open).toBe(1);
    expect(asked.sort()).toEqual(["platform_school_overview", "support_tickets"]);
  });

  const ask = async (user: Record<string, unknown>, path = "/sidebar-counts", method = "GET") => {
    let passed = false;
    let status = 200;
    const res = { locals: {}, status: (s: number) => ((status = s), res), json: () => res };
    await adminAccess({ user, path, method } as never, res as never, () => (passed = true));
    return passed ? "allowed" : status;
  };

  it("opens for platform staff, and for nobody else", async () => {
    expect(await ask({ role: "Support", permissions: ["platform.support.view"] })).toBe("allowed");
    expect(await ask({ role: "InstitutionAdmin", institutionId: "s1", permissions: ["platform.support.view"] })).toBe(403);
    expect(await ask({ role: "Applicant", permissions: [] })).toBe(403);
    expect(await ask({ role: "Support", permissions: ["platform.support.view"] }, "/sidebar-counts", "POST")).toBe(403);
  });
});
