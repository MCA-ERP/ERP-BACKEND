import { afterEach, describe, expect, it, vi } from "vitest";

describe("structured logging", () => {
  const keep = { log: console.log, error: console.error };
  afterEach(() => { console.log = keep.log; console.error = keep.error; vi.resetModules(); delete process.env.LOG_FORMAT; });

  it("writes one JSON line per event and blanks personal details", async () => {
    process.env.LOG_FORMAT = "json";
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const { installStructuredLogging } = await import("./log");
    installStructuredLogging();
    console.log("Reminder for asha@school.in, phone 9876543210 queued");
    const line = JSON.parse(String(out.mock.calls[0][0]));
    expect(line.level).toBe("info");
    expect(line.msg).not.toContain("asha@school.in");
    expect(line.msg).not.toContain("9876543210");
    expect(typeof line.time).toBe("string");
    out.mockRestore();
  });
});
