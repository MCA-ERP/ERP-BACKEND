import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { scan, tenantTables } from "./tenant-scan";

/**
 * Cross-school safety net. The API reads with the service-role key, which skips Row Level Security, so every query on a
 * school's table has to be tied to that school (institution_id) in the code itself. This test reads the source and fails
 * when a query appears that is not.
 *
 * The queries listed in tenant-scope.baseline.json were reviewed: they work on an id that was already checked against
 * the school, a person's own profile, or a row that was just created. A new query that is not tied to a school fails here.
 * Fix it by adding `.eq("institution_id", inst)`. Only if it truly cannot carry one, review it and refresh the list:
 *   npx tsx scripts/tenant-report.ts --write
 */
const baseline = JSON.parse(fs.readFileSync(path.join(__dirname, "tenant-scope.baseline.json"), "utf8")) as Record<string, number>;

describe("school data stays inside the school", () => {
  const all = scan();

  it("finds the queries it is meant to check", () => {
    expect(tenantTables().size).toBeGreaterThan(250);
    expect(all.length).toBeGreaterThan(1800);
  });

  it("has no query on a school's table that is not tied to that school, beyond the reviewed list", () => {
    const seen: Record<string, number> = {};
    const fresh: string[] = [];
    for (const q of all.filter((x) => !x.scoped)) {
      const key = `${q.file}::${q.table}::${q.chain}`;
      seen[key] = (seen[key] ?? 0) + 1;
      if (seen[key] > (baseline[key] ?? 0)) fresh.push(`${q.file}:${q.line}  ${q.table}  ${q.chain.slice(0, 100)}`);
    }
    expect(fresh, `Queries not tied to a school:\n${fresh.join("\n")}`).toEqual([]);
  });

  it("never changes or deletes a school's row by id alone, beyond the reviewed list", () => {
    const risky = all.filter((q) => q.idOnly && q.write).map((q) => `${q.file}::${q.table}::${q.chain}`);
    expect(risky.filter((k) => !(k in baseline)), "A write by id alone has appeared: add the school to it.").toEqual([]);
    expect(risky.length).toBeLessThanOrEqual(3);
  });
});
