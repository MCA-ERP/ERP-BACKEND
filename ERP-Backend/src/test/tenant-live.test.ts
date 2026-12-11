import { describe, expect, it } from "vitest";
import fs from "node:fs";

/**
 * The real thing: sign in as a person at school A, ask the running API for school B's records by their ids, and
 * require that nothing comes back. Needs a TEST copy of the platform with two seeded schools (never production), so it
 * runs only when TENANT_PROBE points at a file like:
 *   { "api": "https://staging.example.com/api/v1", "tokenA": "<school A admin's access token>",
 *     "markers": ["a name that only exists at school B"],
 *     "probes": [ "/school/students/<school B student id>", "/school/staff/<school B staff id>", ... ] }
 * A probe passes when the API refuses (400-404) or answers without any marker text.
 */
const file = process.env.TENANT_PROBE;

describe.skipIf(!file)("school A cannot read school B through the running API", () => {
  const cfg = file ? (JSON.parse(fs.readFileSync(file, "utf8")) as { api: string; tokenA: string; markers: string[]; probes: string[] }) : null;

  it.each(cfg?.probes ?? [])("%s", async (probe) => {
    const res = await fetch(cfg!.api + probe, { headers: { Authorization: `Bearer ${cfg!.tokenA}` } });
    const body = await res.text();
    expect(res.status === 200 || (res.status >= 400 && res.status <= 404)).toBe(true);
    for (const m of cfg!.markers) expect(body.includes(m), `school B text "${m}" came back from ${probe}`).toBe(false);
  });
});
