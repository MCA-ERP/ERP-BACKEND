/**
 * Starts the mock Supabase and the API on this machine, runs the load scenarios and prints the results.
 * The API is started with every database setting pointed at the mock, so no real data is touched.
 *
 *   node scripts/load/run-local.mjs [--app <backend folder>] [--instances 1] [--vus 200] [--duration 20] [--label after]
 */
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { args, run } from "./loadtest.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const a = args(process.argv.slice(2));
const app = path.resolve(a.app || root);
const MOCK = 54999, API = 5055;
const vus = Number(a.vus || 200), duration = Number(a.duration || 20), instances = String(a.instances || 1);

const tsx = path.join(root, "node_modules/tsx/dist/cli.mjs");
const children = [];
const start = (script, argv, cwd, env) => {
  const child = spawn(process.execPath, [...argv, script], { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "inherit"] });
  children.push(child);
  return child;
};
const waitFor = async (url) => {
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(url)).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${url} did not start.`);
};
const stats = async () => (await fetch(`http://127.0.0.1:${MOCK}/__stats`)).json();

const mockUrl = `http://127.0.0.1:${MOCK}`;
const apiEnv = {
  PORT: String(API), NODE_ENV: "development", TRUST_PROXY: "true", DISABLE_SCHEDULER: "true", WEB_CONCURRENCY: instances,
  SUPABASE_URL: mockUrl, SUPABASE_ANON_KEY: "mock-anon", SUPABASE_SERVICE_ROLE_KEY: "mock-service",
  // set, though empty, so that the project's .env cannot fill them in with real ones
  DATABASE_URL: "", DATABASE_POOLER_URL: "", REDIS_URL: a.redis || "", NODE_OPTIONS: "",
  API_REPLICAS: "1",
};

try {
  if (!existsSync(path.join(app, "src/server.ts"))) throw new Error(`No API found in ${app}.`);
  for (const url of [`${mockUrl}/__stats`, `http://127.0.0.1:${API}/`]) {
    if (await fetch(url).then(() => true, () => false)) throw new Error(`Something is already listening at ${url}. Stop it first.`);
  }
  start(path.join(here, "mock-supabase.mjs"), [], here, {});
  await waitFor(`${mockUrl}/__stats`);
  // raw speed is measured with the per-person limit out of the way; one_address runs with the limits as shipped
  const NO_LIMITS = { API_USER_LIMIT_PER_MINUTE: "1000000000", API_ANON_LIMIT_PER_MINUTE: "1000000000", API_IP_LIMIT_PER_MINUTE: "1000000000" };
  const AS_SHIPPED = { API_USER_LIMIT_PER_MINUTE: "", API_ANON_LIMIT_PER_MINUTE: "", API_IP_LIMIT_PER_MINUTE: "", AUTH_CACHE_TTL_SECONDS: "" };
  const results = {};
  const SCENARIOS = [
    ["auth", { scenario: "auth", think: 0 }, NO_LIMITS],
    ["student", { scenario: "student", think: 0 }, NO_LIMITS],
    // 200 people of one school behind one address, each asking once a second
    ["one_address", { scenario: "auth", think: 1000, oneAddress: true }, {}],
  ];
  for (const [name, options, limits] of SCENARIOS) {
    // a fresh API for each scenario, so one scenario's counters and caches do not carry into the next
    const api = start("src/server.ts", [tsx], app, { ...apiEnv, ...AS_SHIPPED, ...limits });
    await waitFor(`http://127.0.0.1:${API}/`);
    await new Promise((r) => setTimeout(r, Number(instances) > 1 ? 4000 : 500));
    await fetch(`${mockUrl}/__reset`);
    const r = await run({ target: `http://127.0.0.1:${API}`, vus, duration, ...options });
    const s = await stats();
    const upstream = Object.values(s.calls).reduce((x, y) => x + y, 0);
    results[name] = { ...r, upstream_calls: upstream, upstream_per_request: +(upstream / r.requests).toFixed(2), upstream_auth_calls: s.calls["auth/user"] || 0, upstream_mb: +(s.bytes / 1e6).toFixed(1) };
    console.log(name, JSON.stringify(results[name]));
    api.kill();
    await new Promise((r) => api.once("exit", r));
    await new Promise((r) => setTimeout(r, 1000));
  }
  const report = { label: a.label || "run", instances: Number(instances), vus, duration, results };
  if (a.out) writeFileSync(a.out, JSON.stringify(report, null, 2));
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  for (const c of children) c.kill();
  setTimeout(() => process.exit(), 500).unref();
}
