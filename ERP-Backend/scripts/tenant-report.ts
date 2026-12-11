import { scan } from "../src/test/tenant-scan";
const all = scan();
const bad = all.filter((q) => !q.scoped);
const risky = bad.filter((q) => q.idOnly);
console.log(`queries on school tables: ${all.length}, not tied to a school in the same statement: ${bad.length}, of which by id only: ${risky.length} (writes: ${risky.filter((q) => q.write).length})`);
const by: Record<string, number> = {};
for (const q of risky) by[q.file] = (by[q.file] ?? 0) + 1;
console.log(Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, 25).map(([f, n]) => `${n}\t${f}`).join("\n"));
if (process.argv[2] === "--list") for (const q of risky) console.log(`${q.write ? "WRITE" : "read "}\t${q.file}:${q.line}\t${q.table}\t${q.chain.slice(0, 110)}`);

if (process.argv[2] === "--write") {
  const fs = require("node:fs") as typeof import("node:fs");
  const counts: Record<string, number> = {};
  for (const q of bad) { const k = `${q.file}::${q.table}::${q.chain}`; counts[k] = (counts[k] ?? 0) + 1; }
  fs.writeFileSync("src/test/tenant-scope.baseline.json", JSON.stringify(counts, null, 1) + "\n");
  console.log(`baseline written: ${Object.keys(counts).length} entries`);
}
