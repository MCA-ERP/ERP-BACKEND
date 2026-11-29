/**
 * Load test for the API. Runs against this machine, or a staging host you name explicitly. Never production.
 *
 *   node scripts/load/loadtest.mjs --vus 200 --duration 30                 (local API on the mock, see run-local.mjs)
 *   node scripts/load/loadtest.mjs --target https://api-staging.example.com --staging-host api-staging.example.com \
 *        --tokens tokens.txt --paths paths.txt
 *
 * Sends GET requests only.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);
const STAGING_LABEL = /(^|[.-])(staging|stage|uat|preprod|test|qa|sandbox)([.-]|$)/i;

/** Throws unless the address is this machine, or a test host the person typed twice. */
export function assertSafeTarget(target, stagingHost) {
  const url = new URL(target);
  if (LOCAL.has(url.hostname)) return url;
  if (!stagingHost || url.hostname !== stagingHost) throw new Error(`Refusing to load test ${url.hostname}: only this machine, or a staging host repeated in --staging-host.`);
  // the label has to be in the host name itself, not in the registered domain (example.test)
  const sub = url.hostname.split(".").slice(0, -2).join(".");
  if (!STAGING_LABEL.test(sub)) throw new Error(`Refusing to load test ${url.hostname}: its name does not mark it as staging, UAT, QA or similar.`);
  if (/(^|[.-])(prod|production|live)([.-]|$)/i.test(sub)) throw new Error(`Refusing to load test ${url.hostname}: it looks like production.`);
  return url;
}

export function percentileOf(sorted, p) {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] : 0;
}

/** A token shaped like a Supabase one. Only the mock accepts it. */
export function mockToken(n) {
  const part = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const hex = String(n).padStart(12, "0");
  return `${part({ alg: "HS256", typ: "JWT" })}.${part({ sub: `44444444-0000-4000-8000-${hex}`, session_id: `55555555-0000-4000-8000-${hex}`, exp: Math.floor(Date.now() / 1000) + 3600 })}.c2lnbmF0dXJl`;
}
const mockStudent = (n) => `22222222-0000-4000-8000-${String(n).padStart(12, "0")}`;

export async function run({ target, stagingHost, vus = 100, duration = 20, think = 0, oneAddress = false, tokens, paths, scenario = "mixed" }) {
  const base = assertSafeTarget(target, stagingHost).origin;
  const SCENARIOS = {
    auth: () => "/api/v1/auth/me",
    student: (n) => `/api/v1/school/fees/dues/${mockStudent(n % 500)}`,
    mixed: (n, i) => (i % 5 === 4 ? `/api/v1/school/fees/dues/${mockStudent((n + i) % 500)}` : "/api/v1/auth/me"),
  };
  if (!LOCAL.has(new URL(base).hostname) && !tokens) throw new Error("A staging run needs --tokens (one access token per line, from test accounts).");
  const pick = paths ? (n, i) => paths[(n + i) % paths.length] : SCENARIOS[scenario];
  if (!pick) throw new Error(`Unknown scenario ${scenario}.`);

  const times = [], status = {};
  const end = Date.now() + duration * 1000;
  const user = async (n) => {
    const token = tokens ? tokens[n % tokens.length] : mockToken(n);
    // one address for everyone (a school behind one NAT), or one each; honoured only by an API with TRUST_PROXY=true
    const address = oneAddress ? "203.0.113.10" : `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
    for (let i = 0; Date.now() < end; i++) {
      const started = performance.now();
      try {
        const res = await fetch(base + pick(n, i), { redirect: "manual", signal: AbortSignal.timeout(30_000), headers: { authorization: `Bearer ${token}`, ...(LOCAL.has(new URL(base).hostname) ? { "x-forwarded-for": address } : {}) } });
        await res.arrayBuffer();
        status[res.status] = (status[res.status] || 0) + 1;
        if (res.ok) times.push(performance.now() - started);
      } catch {
        status.failed = (status.failed || 0) + 1;
      }
      if (think) await new Promise((r) => setTimeout(r, think));
    }
  };
  const t0 = Date.now();
  await Promise.all(Array.from({ length: vus }, (_, n) => user(n)));
  const seconds = (Date.now() - t0) / 1000;
  times.sort((a, b) => a - b);
  const total = Object.values(status).reduce((a, b) => a + b, 0);
  const round = (v) => Math.round(v);
  return {
    vus, seconds: round(seconds), requests: total, ok: times.length, status,
    ok_per_second: round(times.length / seconds),
    ok_ms: { p50: round(percentileOf(times, 0.5)), p95: round(percentileOf(times, 0.95)), p99: round(percentileOf(times, 0.99)), max: round(times.at(-1) || 0) },
  };
}

export function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) continue;
    const key = argv[i].slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase());
    out[key] = argv[i + 1] === undefined || argv[i + 1].startsWith("--") ? true : argv[++i];
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const a = args(process.argv.slice(2));
  const lines = (file) => (file ? readFileSync(file, "utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : undefined);
  run({ target: a.target || "http://127.0.0.1:5055", stagingHost: a.stagingHost, vus: Number(a.vus || 100), duration: Number(a.duration || 20), think: Number(a.think || 0), oneAddress: !!a.oneAddress, scenario: a.scenario || "mixed", tokens: lines(a.tokens), paths: lines(a.paths) })
    .then((r) => console.log(JSON.stringify(r, null, 2)))
    .catch((e) => { console.error(e.message); process.exit(1); });
}
