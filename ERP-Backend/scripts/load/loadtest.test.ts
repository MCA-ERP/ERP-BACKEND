import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript script
import { assertSafeTarget } from "./loadtest.mjs";

describe("load test targets", () => {
  it("allows this machine", () => {
    for (const t of ["http://localhost:5000", "http://127.0.0.1:5055", "http://[::1]:5000"]) expect(() => assertSafeTarget(t)).not.toThrow();
  });
  it("allows a named staging host", () => {
    expect(() => assertSafeTarget("https://api-staging.school.example", "api-staging.school.example")).not.toThrow();
    expect(() => assertSafeTarget("https://api.uat.school.example", "api.uat.school.example")).not.toThrow();
  });
  it("refuses anything else", () => {
    expect(() => assertSafeTarget("https://api-staging.school.example")).toThrow();
    expect(() => assertSafeTarget("https://api-staging.school.example", "other.school.example")).toThrow();
    expect(() => assertSafeTarget("https://api.school.example", "api.school.example")).toThrow();
    expect(() => assertSafeTarget("https://school.test", "school.test")).toThrow();
    expect(() => assertSafeTarget("https://test.prod.school.example", "test.prod.school.example")).toThrow();
  });
});
