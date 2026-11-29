/**
 * A stand-in for Supabase (sign-in service and REST API) for load tests on one machine.
 * It answers from memory after a fixed delay and counts every call the API makes to it.
 * It checks no passwords or signatures: never expose it beyond 127.0.0.1.
 */
import http from "node:http";

const PORT = Number(process.env.MOCK_PORT || 54999);
const LATENCY = Number(process.env.MOCK_LATENCY_MS ?? 20);
const STUDENTS = Number(process.env.MOCK_STUDENTS || 2000);

export const INST = "11111111-1111-4111-8111-111111111111";
const id = (prefix, n) => `${prefix}-0000-4000-8000-${String(n).padStart(12, "0")}`;
const studentId = (n) => id("22222222", n);

const MODULES = ["student_information", "admissions", "timetable", "attendance", "examinations", "lms", "fees", "finance", "hr", "payroll", "transport", "library", "inventory", "communication", "hostel", "health", "activities", "reports", "front_office"];

const enrolments = Array.from({ length: STUDENTS }, (_, n) => ({
  id: id("33333333", n), student_id: studentId(n), institution_id: INST, academic_year_id: "y1", roll_no: String(n % 40), status: "Enrolled", grade_id: "g1", section_id: "s1",
  grades: { name: "Class 5", sort_order: 5 }, sections: { name: "A" },
  students: { id: studentId(n), registration_no: `R${n}`, first_name: "Student", last_name: String(n), gender: "F", status: "Enrolled", deleted_at: null },
}));

const tables = {
  user_sessions: [],
  platform_settings: [],
  ip_allowlist: [],
  ip_blocklist: [],
  role_permissions: ["sis.student.view", "finance.fees.manage", "finance.payment.collect", "finance.reports.view", "academics.setup.manage"].map((code) => ({ permissions: { code } })),
  role_modules: [],
  role_page_denials: [],
  roles: [{ id: "r1", name: "Accountant", display_name: "Accountant", role_permissions: [] }],
  institutions: [{ id: INST, status: "Active", name: "Load Test School", address: "" }],
  subscriptions: [{ institution_id: INST, is_current: true, plan_id: "p1", plans: { code: "all", student_limit: null } }],
  modules: MODULES.map((code) => ({ code, name: code, is_core: true, is_enabled: true })),
  institution_modules: [],
  module_dependencies: [],
  plan_modules: [],
  academic_years: [{ id: "y1", institution_id: INST, name: "2026-2027", is_current: true, start_date: "2026-06-01" }],
  student_enrollments: enrolments,
  student_fee_plans: [],
  fee_groups: [{ id: "fg1", institution_id: INST, name: "Primary", classes: "Class 5", status: "Active" }],
  grades: [{ id: "g1", institution_id: INST, name: "Class 5", sort_order: 5 }],
  fee_structure: [{ group_id: "fg1", head_id: "h1", amount: 60000, fee_heads: { optional_text: "No" } }],
  fee_section_overrides: [],
  fee_optional: [],
  fee_settings: [],
  fee_payment_lines: [],
  fee_payments: [],
};

const profileFor = (authId) => ({
  id: `profile-${authId}`, auth_user_id: authId, status: "active", must_change_password: false, role_id: "r1", institution_id: INST, campus_id: null,
  first_name: "Load", last_name: "User", admin_access: null, roles: { name: "Accountant", display_name: "Accountant", data_scope: "school" },
});

let calls = {};
let bytes = 0;

function filtered(rows, params) {
  let out = rows;
  for (const [key, raw] of params) {
    if (["select", "order", "limit", "offset", "or"].includes(key) || key.includes(".")) continue;
    if (raw.startsWith("eq.")) out = out.filter((r) => !(key in r) || String(r[key]) === raw.slice(3));
    else if (raw.startsWith("in.(")) {
      const set = new Set(raw.slice(4, -1).split(",").map((v) => v.replace(/^"|"$/g, "")));
      out = out.filter((r) => !(key in r) || set.has(String(r[key])));
    }
  }
  const limit = Number(params.get("limit") || 0);
  return limit ? out.slice(0, limit) : out;
}

function claims(req) {
  try {
    return JSON.parse(Buffer.from((req.headers.authorization || "").split(".")[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://mock");
  const send = (status, body) => {
    const text = body === undefined ? "" : JSON.stringify(body);
    bytes += text.length;
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
    res.end(text);
  };
  if (url.pathname === "/__stats") return send(200, { calls, bytes, latency_ms: LATENCY, students: STUDENTS });
  if (url.pathname === "/__reset") { calls = {}; bytes = 0; return send(200, {}); }

  const name = url.pathname.replace(/^\/(rest|auth)\/v1\//, "");
  calls[name === "user" ? "auth/user" : name] = (calls[name === "user" ? "auth/user" : name] || 0) + 1;
  req.resume();
  req.on("end", () => setTimeout(() => {
    if (url.pathname === "/auth/v1/user") {
      const c = claims(req);
      if (!c?.sub || c.exp * 1000 < Date.now()) return send(401, { message: "invalid token" });
      return send(200, { id: c.sub, aud: "authenticated", email: `${c.sub}@load.test`, email_confirmed_at: "2026-01-01T00:00:00Z" });
    }
    if (req.method !== "GET" && req.method !== "HEAD") return send(200, []);
    let rows;
    if (name === "user_profiles") {
      const authId = url.searchParams.get("auth_user_id")?.replace(/^eq\./, "");
      rows = authId ? [profileFor(authId)] : [];
    } else rows = filtered(tables[name] ?? [], url.searchParams);
    if ((req.headers.accept || "").includes("pgrst.object")) return rows.length === 1 ? send(200, rows[0]) : send(406, { code: "PGRST116", message: "not one row" });
    send(200, rows);
  }, LATENCY));
});

server.listen(PORT, "127.0.0.1", () => console.log(`mock supabase on 127.0.0.1:${PORT} (delay ${LATENCY} ms, ${STUDENTS} students)`));
