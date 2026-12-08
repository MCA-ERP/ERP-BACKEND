import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ row: null as { status: string; trial_ends_on: string | null } | null, asked: [] as string[] }));
vi.mock("../../../db/client", () => ({
  supabaseAdmin: { from: () => ({ select: () => ({ eq: (_c: string, v: string) => ({ maybeSingle: async () => { state.asked.push(v); return { data: state.row, error: null }; } }) }) }) },
}));

import { trialNotice } from "./topbar.service";

const now = new Date("2026-12-07T06:00:00Z");
const on = (trial_ends_on: string | null, status = "Trial") => { state.row = { status, trial_ends_on }; return trialNotice("school-1", now); };

describe("the School Admin's trial notice", () => {
  it("appears from 15 days before the end, and turns critical in the last 3", async () => {
    expect(await on("2026-12-23")).toBeNull();
    expect(await on("2026-12-22")).toMatchObject({ severity: "warning", title: "Your free trial ends in 15 days", href: "/school/billing" });
    expect(await on("2026-12-08")).toMatchObject({ severity: "critical", title: "Your free trial ends in 1 day" });
    expect(await on("2026-12-07")).toMatchObject({ title: "Your free trial ends today" });
    expect(await on("2026-12-01")).toMatchObject({ title: "Your free trial has ended" });
  });

  it("is not shown to a school that is not on trial, and reads only its own school", async () => {
    expect(await on("2026-12-08", "Active")).toBeNull();
    expect(await on(null)).toBeNull();
    expect(new Set(state.asked)).toEqual(new Set(["school-1"]));
  });
});
