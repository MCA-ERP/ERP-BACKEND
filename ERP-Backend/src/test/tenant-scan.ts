import fs from "node:fs";
import path from "node:path";

/**
 * Finds every database query in the school-facing code and says whether it is tied to one school.
 *
 * The API reads and writes with the service-role key, which skips Row Level Security, so a query that forgets its
 * `institution_id` filter can show one school's data to another. This reads the source (no database needed) and lists
 * those queries, so a new one that is not tied to a school fails the build.
 */
export interface Query { file: string; line: number; table: string; chain: string; scoped: boolean; idOnly: boolean; write: boolean }

const ROOT = path.resolve(__dirname, "..");
/** Platform-team code works across every school on purpose and is guarded by platform permissions instead. */
const PLATFORM_DIRS = ["modules/admin", "modules/billing", "modules/integrations", "modules/public", "modules/auth", "modules/help", "modules/messaging"];

/** Tables that carry institution_id, read from the migrations. */
export function tenantTables(): Set<string> {
  const dir = path.resolve(ROOT, "..", "db", "migrations");
  const sql = fs.readdirSync(dir).sort().map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("\n");
  const norm = (n: string) => n.replace(/"/g, "").replace(/^public\./, "").toLowerCase();
  const out = new Set<string>();
  for (const m of sql.matchAll(/create table(?: if not exists)?\s+([\w."]+)\s*\(([\s\S]*?)\n\s*\)\s*;/gi)) if (/\binstitution_id\b/i.test(m[2])) out.add(norm(m[1]));
  for (const m of sql.matchAll(/alter table(?: if exists)?\s+([\w."]+)\s+add column(?: if not exists)?\s+institution_id\b/gi)) out.add(norm(m[1]));
  return out;
}

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? files(p) : /\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [p] : [];
  });
}

/** From the "(" at `open`, the index just past its matching ")" — strings and template literals are skipped. */
function close(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === "\"" || c === "'" || c === "`") { const q = c; for (i++; i < src.length && src[i] !== q; i++) if (src[i] === "\\") i++; continue; }
    if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i + 1;
  }
  return src.length;
}

export function scan(): Query[] {
  const tables = tenantTables();
  const out: Query[] = [];
  for (const file of files(path.join(ROOT, "modules"))) {
    const rel = path.relative(ROOT, file).split(path.sep).join("/");
    if (PLATFORM_DIRS.some((d) => rel.startsWith(d + "/"))) continue;
    const src = fs.readFileSync(file, "utf8");
    for (const m of src.matchAll(/\.from\(\s*["'`]([a-z_0-9]+)["'`]\s*\)/g)) {
      const table = m[1];
      if (!tables.has(table)) continue;
      // follow the chain: .select(...).eq(...).order(...) across lines
      let end = (m.index ?? 0) + m[0].length;
      for (;;) {
        const rest = src.slice(end);
        const next = rest.match(/^\s*\.([a-zA-Z_]+)\s*\(/);
        if (!next) break;
        end = close(src, end + next[0].length - 1);
      }
      const chain = src.slice(m.index ?? 0, end).replace(/\s+/g, " ");
      // the statement the chain sits in, for filters built on a variable before the chain runs
      const before = src.slice(Math.max(0, (m.index ?? 0) - 400), m.index ?? 0);
      const scoped = /institution_id|institutionId|\binst\b|\binstitution\b/.test(chain) || /\bq\s*=\s*$/.test(before.trimEnd());
      const write = /\.(insert|update|upsert|delete)\(/.test(chain);
      const idOnly = !scoped && /\.eq\(\s*["']id["']/.test(chain);
      out.push({ file: rel, line: src.slice(0, m.index).split("\n").length, table, chain: chain.slice(0, 160), scoped, idOnly, write });
    }
  }
  return out;
}
