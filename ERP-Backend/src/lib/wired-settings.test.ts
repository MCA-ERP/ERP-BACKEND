import { beforeEach, describe, expect, it, vi } from "vitest";

const saved: Record<string, unknown> = {};
vi.mock("../modules/admin/settings.service", () => ({ getSetting: async (key: string, fallback: unknown) => saved[key] ?? fallback, getSettings: async () => saved }));
vi.mock("../../db/client", () => ({ supabaseAdmin: {}, supabasePublic: {} }));

import { platformRequiresCode } from "../modules/auth/otp";
import { parentMayContinue } from "./maintenance";
import { passwordExpired } from "./password-expiry";
import { checkUploadLimits } from "./private-files";

beforeEach(() => { for (const k of Object.keys(saved)) delete saved[k]; });
const MB = 1024 * 1024;

describe("sign-in codes", () => {
  it("asks nobody until switched on, then principals and accountants only", async () => {
    expect(await platformRequiresCode("school", "Principal")).toBe(false);
    saved["security.require_2fa_principals"] = true;
    expect(await platformRequiresCode("school", "Principal")).toBe(true);
    expect(await platformRequiresCode("school", "Accountant")).toBe(true);
    expect(await platformRequiresCode("school", "Teacher")).toBe(false);
    expect(await platformRequiresCode("school", "InstitutionAdmin")).toBe(false);
  });
});

describe("password expiry", () => {
  const now = Date.parse("2026-12-08T00:00:00Z");
  it("is off at 0 days", () => expect(passwordExpired(0, "2000-01-01T00:00:00Z", undefined, now)).toBe(false));
  it("counts from the last change, else from when the account was made", () => {
    expect(passwordExpired(90, "2026-11-01T00:00:00Z", "2020-01-01T00:00:00Z", now)).toBe(false);
    expect(passwordExpired(90, "2026-01-01T00:00:00Z", "2026-11-01T00:00:00Z", now)).toBe(true);
    expect(passwordExpired(90, undefined, "2026-01-01T00:00:00Z", now)).toBe(true);
    expect(passwordExpired(90, undefined, undefined, now)).toBe(false);
  });
});

describe("read-only parent app during maintenance", () => {
  it("lets a parent look and sign out, nothing else", () => {
    expect(parentMayContinue(true, "Parent", "GET", "/api/v1/parent/home")).toBe(true);
    expect(parentMayContinue(true, "Parent", "POST", "/api/v1/auth/logout")).toBe(true);
    expect(parentMayContinue(true, "Parent", "POST", "/api/v1/parent/leave")).toBe(false);
    expect(parentMayContinue(true, "Teacher", "GET", "/api/v1/teacher/home")).toBe(false);
    expect(parentMayContinue(false, "Parent", "GET", "/api/v1/parent/home")).toBe(false);
  });
});

describe("upload limits", () => {
  it("accepts PDF, JPG and PNG up to 5 MB when nothing is saved", async () => {
    for (const ext of ["pdf", "jpg", "png"]) await expect(checkUploadLimits(ext, 5 * MB)).resolves.toBeUndefined();
  });
  it("applies the saved sizes to documents and images separately", async () => {
    saved["files.max_image_mb"] = 1;
    await expect(checkUploadLimits("jpg", 2 * MB)).rejects.toThrow("Images can be up to 1 MB.");
    await expect(checkUploadLimits("pdf", 2 * MB)).resolves.toBeUndefined();
  });
  it("refuses a type that was taken off the list", async () => {
    saved["files.allowed_types"] = "PDF, JPEG";
    await expect(checkUploadLimits("png", 10)).rejects.toThrow("PNG files are not accepted");
    await expect(checkUploadLimits("jpg", 10)).resolves.toBeUndefined();
  });
});
