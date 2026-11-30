import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import fs from "fs";
import path from "path";

/**
 * Who can read and write children's health and counselling records. The real routers and services run against a small
 * in-memory database holding two schools, so a refused read is shown by the request being made, not by reading the code.
 */
type Row = Record<string, unknown>;
const db = vi.hoisted(() => ({ tables: {} as Record<string, Record<string, unknown>[]>, writes: [] as { table: string; op: string; rows: Record<string, unknown>[] }[] }));

vi.mock("../../../db/client", () => {
  const at = (row: Row, key: string): unknown => key.split(".").reduce<unknown>((v, k) => (Array.isArray(v) ? (v[0] as Row | undefined)?.[k] : (v as Row | undefined)?.[k]), row);
  class Query {
    private tests: ((r: Row) => boolean)[] = []; private op = "select"; private payload: Row[] = []; private single_ = false; private max = Infinity;
    constructor(private table: string) {}
    select() { return this; }
    eq(k: string, v: unknown) { this.tests.push((r) => at(r, k) === v); return this; }
    neq(k: string, v: unknown) { this.tests.push((r) => at(r, k) !== v); return this; }
    in(k: string, v: unknown[]) { this.tests.push((r) => v.includes(at(r, k))); return this; }
    is(k: string, v: unknown) { this.tests.push((r) => (at(r, k) ?? null) === v); return this; }
    gte(k: string, v: string) { this.tests.push((r) => String(at(r, k)) >= v); return this; }
    lte(k: string, v: string) { this.tests.push((r) => String(at(r, k)) <= v); return this; }
    lt(k: string, v: string) { this.tests.push((r) => String(at(r, k)) < v); return this; }
    gt(k: string, v: string) { this.tests.push((r) => String(at(r, k)) > v); return this; }
    not() { return this; }
    ilike(k: string, v: string) { this.tests.push((r) => String(at(r, k)).toLowerCase() === v.toLowerCase()); return this; }
    order() { return this; }
    range() { return this; }
    limit(n: number) { this.max = n; return this; }
    maybeSingle() { this.single_ = true; return this; }
    single() { this.single_ = true; return this; }
    insert(rows: Row | Row[]) { this.op = "insert"; this.payload = [rows].flat(); return this; }
    upsert(rows: Row | Row[]) { return this.insert(rows); }
    update(row: Row) { this.op = "update"; this.payload = [row]; return this; }
    delete() { this.op = "delete"; return this; }
    private run() {
      const all = (db.tables[this.table] ??= []);
      let rows: Row[];
      if (this.op === "insert") { rows = this.payload.map((p, i) => ({ id: `00000000-0000-4000-8000-${String(all.length + i).padStart(12, "0")}`, ...p })); all.push(...rows); }
      else {
        rows = all.filter((r) => this.tests.every((t) => t(r))).slice(0, this.max);
        if (this.op === "update") rows.forEach((r) => Object.assign(r, this.payload[0]));
      }
      if (this.op !== "select") db.writes.push({ table: this.table, op: this.op, rows });
      return { data: this.single_ ? rows[0] ?? null : rows, error: null, count: rows.length };
    }
    then<T>(done: (v: { data: unknown; error: null; count: number }) => T, fail?: (e: unknown) => T) { return Promise.resolve(this.run()).then(done, fail); }
  }
  return { supabaseAdmin: { from: (t: string) => new Query(t), storage: { from: () => ({ createSignedUrl: async () => ({ data: { signedUrl: "https://signed" }, error: null }) }) } }, getSupabase: () => null };
});

// the signed-in person comes from a test header in place of a real token
vi.mock("../../middleware/authGuard", () => ({
  authGuard: (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const h = req.headers["x-test-user"];
    if (!h) return void res.status(401).json({ error: "Authentication required." });
    req.user = JSON.parse(String(h));
    next();
  },
}));

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const SCHOOL = id(1), OTHER = id(2);
const KID = id(11), SECOND = id(12), FOREIGN = id(13);
const NURSE_ID = id(21), COUNSELLOR_ID = id(22), PARENT_ID = id(23), STRANGER_ID = id(24), TEACHER_ID = id(25);
const SESSION = id(31), MED_UNSIGNED = id(41), MED_SIGNED = id(42), CONSENT_FAKE = id(51), COUNSEL_REQ = id(52), SECTION = id(61), YEAR = id(62), NOTE_PRIVATE = id(71);
const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

function seed() {
  const enrol = (student: string, inst: string, first: string) => ({ id: `e-${student}`, student_id: student, institution_id: inst, academic_year_id: inst === SCHOOL ? YEAR : id(63), roll_no: "1", status: "Enrolled", grade_id: "g", section_id: SECTION, grades: { name: "Class 3", sort_order: 3 }, sections: { name: "A" }, students: { id: student, first_name: first, last_name: "Rao", registration_no: first, status: "Enrolled", deleted_at: null } });
  db.writes.length = 0;
  db.tables = {
    academic_years: [{ id: YEAR, institution_id: SCHOOL, name: "2026-27", is_current: true, start_date: "2026-04-01" }, { id: id(63), institution_id: OTHER, name: "2026-27", is_current: true, start_date: "2026-04-01" }],
    student_enrollments: [enrol(KID, SCHOOL, "Aadhya"), enrol(SECOND, SCHOOL, "Rudra"), enrol(FOREIGN, OTHER, "Zed")],
    students: [{ id: KID, institution_id: SCHOOL, first_name: "Aadhya", last_name: "Rao", registration_no: "A1", roll_no: "1", deleted_at: null }, { id: SECOND, institution_id: SCHOOL, first_name: "Rudra", last_name: "Joshi", registration_no: "A2", roll_no: "2", deleted_at: null }],
    student_health: [{ student_id: KID, institution_id: SCHOOL, blood_group: "B+", allergies: "peanuts", conditions: "Asthma", severe_allergy: true, care_note: "", doctor_name: "Dr. Secret", insurance: "Policy 99", contact1_name: "", contact1_mobile: "", contact2_name: "", contact2_mobile: "", updated_on: today }],
    guardians: [{ id: "gp", institution_id: SCHOOL, user_profile_id: PARENT_ID, full_name: "Lalitha Rao", phone: "9999999999", login_status: "Active" }, { id: "gs", institution_id: SCHOOL, user_profile_id: STRANGER_ID, full_name: "Other Parent", phone: "8888888888", login_status: "Active" }],
    student_guardians: [{ guardian_id: "gp", student_id: KID, relation: "Mother", guardians: { institution_id: SCHOOL, full_name: "Lalitha Rao", phone: "9999999999" } }, { guardian_id: "gs", student_id: SECOND, relation: "Father", guardians: { institution_id: SCHOOL, full_name: "Other Parent", phone: "8888888888" } }],
    medication_records: [
      { id: MED_UNSIGNED, institution_id: SCHOOL, student_id: KID, medicine: "Amoxicillin 250 mg", dose_when: "13:00 daily", until: "2099-01-01", consent: false, status: "Active" },
      { id: MED_SIGNED, institution_id: SCHOOL, student_id: KID, medicine: "Cetirizine 5 mg", dose_when: "As needed", until: "2099-01-01", consent: true, status: "Active" },
    ],
    counselling_sessions: [{ id: SESSION, institution_id: SCHOOL, student_id: KID, session_at: `${today}T12:00:00+05:30`, referred_by: "IR-0066", counsellor: "C", status: "Scheduled" }],
    counselling_notes: [{ id: NOTE_PRIVATE, institution_id: SCHOOL, session_id: SESSION, body: "PRIVATE NOTE", shared: false, created_at: "2026-01-01" }],
    parent_requests: [
      { id: CONSENT_FAKE, code: "PR-1", institution_id: SCHOOL, kind: "app", req_type: "Medication consent", guardian_id: "gp", student_id: KID, details: `Montelukast 10 mg · once at 1 pm · ${today} to 2099-01-01 · consent given`, status: "Sent", created_by: TEACHER_ID, raised_on: today },
      { id: COUNSEL_REQ, code: "PR-2", institution_id: SCHOOL, kind: "app", req_type: "Counselling", guardian_id: "gp", student_id: KID, details: `Something at home · Parent only · ${today}, Morning · SECRET DETAIL`, status: "Sent", created_by: PARENT_ID, raised_on: today, guardians: { full_name: "Lalitha Rao" } },
    ],
    user_profiles: [{ id: PARENT_ID, institution_id: SCHOOL, first_name: "Lalitha", last_name: "Rao", roles: { name: "Parent" } }, { id: TEACHER_ID, institution_id: SCHOOL, first_name: "T", last_name: "T", roles: { name: "Faculty" } }, { id: NURSE_ID, institution_id: SCHOOL, first_name: "Vani", last_name: "Nair", roles: { name: "SchoolNurse" } }, { id: COUNSELLOR_ID, institution_id: SCHOOL, first_name: "C", last_name: "C", roles: { name: "Counsellor" } }],
  };
}

const user = (role: string, profileId: string, inst: string | null = SCHOOL, modules = ["health_welfare"]) => ({ id: profileId, profileId, role, email: `${role}@test.invalid`, institutionId: inst, modules, permissions: [] });
const NURSE = user("SchoolNurse", NURSE_ID), COUNSELLOR = user("Counsellor", COUNSELLOR_ID);
let server: Server; let base = "";

beforeAll(async () => {
  const { healthDeskRouter } = await import("./health.routes");
  const { auditLogger } = await import("../../middleware/auditLogger");
  const app = express(); app.use(express.json()); app.use(auditLogger); app.use("/api/v1/health-desk", healthDeskRouter);
  await new Promise<void>((done) => { server = app.listen(0, done); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/health-desk`;
}, 60_000);
afterAll(() => { server?.close(); });
beforeEach(seed);

async function call(who: object | null, method: string, url: string, body?: unknown) {
  const res = await fetch(base + url, { method, headers: { "content-type": "application/json", ...(who ? { "x-test-user": JSON.stringify(who) } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, text: await res.text() };
}
const settle = () => new Promise((r) => setTimeout(r, 50));
const RESTRICTED = ["/profiles", `/profiles/${KID}`, "/alerts", "/vaccinations", "/medication", "/consents", "/sick-room", "/check-in", "/register", "/visit-log", "/screening", "/incidents", "/counselling", "/counselling-records", `/counselling/${SESSION}/notes`, "/referrals", "/counselling-requests", "/reports", "/reports/infirmary-register", "/reports/counselling-summary", "/dashboard", "/notifications", "/search?q=aadhya", "/sent-messages"];

describe("who gets into the health desk", () => {
  it("turns away everyone but the school nurse and counsellor, including leaders and the platform's Super Admin", async () => {
    for (const role of ["Parent", "Student", "Faculty", "ClassTeacher", "Receptionist", "Librarian", "TransportManager", "HR", "Principal", "InstitutionAdmin", "SuperAdmin"]) {
      for (const url of RESTRICTED) {
        const r = await call(user(role, TEACHER_ID), "GET", url);
        expect(r.status, `${role} ${url}`).toBe(403);
        expect(r.text).not.toMatch(/peanuts|PRIVATE NOTE|Amoxicillin/);
      }
    }
  });
  it("needs a sign-in and the Health & Welfare module in the plan", async () => {
    expect((await call(null, "GET", "/profiles")).status).toBe(401);
    const r = await call(user("SchoolNurse", NURSE_ID, SCHOOL, ["fees"]), "GET", "/profiles");
    expect(r.status).toBe(403); expect(r.text).toMatch(/MODULE_NOT_IN_PLAN/);
  });
  it("lets the nurse read their own school's records", async () => {
    const r = await call(NURSE, "GET", "/profiles");
    expect(r.status).toBe(200); expect(r.text).toMatch(/peanuts/); expect(r.text).not.toMatch(/Zed/);
  });
});

describe("another school sees nothing", () => {
  const theirs = user("SchoolNurse", id(26), OTHER);
  const theirCounsellor = user("Counsellor", id(27), OTHER);
  it("cannot ask for this school", async () => { expect((await call(theirs, "GET", `/profiles?institution_id=${SCHOOL}`)).status).toBe(403); });
  it("cannot open this school's student, session, consent or medicine by id", async () => {
    expect((await call(theirs, "GET", `/profiles/${KID}`)).status).toBe(404);
    expect((await call(theirCounsellor, "GET", `/counselling/${SESSION}/notes`)).status).toBe(404);
    expect((await call(theirs, "POST", `/consents/${CONSENT_FAKE}`, { action: "approve" })).status).toBe(404);
    expect((await call(theirs, "POST", `/medication/${MED_SIGNED}/dose`, {})).status).toBeGreaterThanOrEqual(400);
    expect(db.tables.medication_doses ?? []).toHaveLength(0);
  });
  it("gets none of this school's names in its own lists", async () => {
    for (const url of RESTRICTED.filter((u) => !u.includes(KID) && !u.includes(SESSION))) {
      const r = await call(theirs, "GET", url);
      expect(r.text, url).not.toMatch(/Aadhya|peanuts|PRIVATE NOTE|Lalitha/);
    }
  });
});

describe("counselling notes", () => {
  it("are read by the counsellor; the nurse sees only shared ones", async () => {
    expect((await call(COUNSELLOR, "GET", `/counselling/${SESSION}/notes`)).text).toMatch(/PRIVATE NOTE/);
    const nurse = await call(NURSE, "GET", `/counselling/${SESSION}/notes`);
    expect(nurse.status).toBe(200); expect(nurse.text).not.toMatch(/PRIVATE NOTE/);
    expect((await call(COUNSELLOR, "POST", `/counselling-notes/${NOTE_PRIVATE}/share`, { shared: true })).status).toBe(200);
    expect((await call(NURSE, "GET", `/counselling/${SESSION}/notes`)).text).toMatch(/PRIVATE NOTE/);
  });
  it("are written and shared only by the counsellor", async () => {
    expect((await call(NURSE, "POST", `/counselling/${SESSION}/notes`, { body: "x y" })).status).toBe(403);
    expect((await call(NURSE, "POST", `/counselling-notes/${NOTE_PRIVATE}/share`, { shared: true })).status).toBe(403);
    expect(db.tables.counselling_notes![0]!.shared).toBe(false);
  });
  it("never reach the audit trail, while the write and the read are both recorded", async () => {
    expect((await call(COUNSELLOR, "POST", `/counselling/${SESSION}/notes`, { body: "VERY PRIVATE WORDS" })).status).toBe(201);
    await call(COUNSELLOR, "GET", `/counselling/${SESSION}/notes`);
    await settle();
    const log = db.tables.audit_logs ?? [];
    expect(log.map((l) => String(l.action))).toEqual(expect.arrayContaining([expect.stringMatching(/^POST .*notes/), expect.stringMatching(/^VIEW .*notes/)]));
    expect(JSON.stringify(log)).not.toMatch(/VERY PRIVATE|PRIVATE NOTE/);
  });
  it("shows the nurse a request's topic and time, never the parent's own words", async () => {
    expect((await call(COUNSELLOR, "GET", "/counselling-requests")).text).toMatch(/SECRET DETAIL/);
    const n = await call(NURSE, "GET", "/counselling-requests");
    expect(n.text).not.toMatch(/SECRET DETAIL/); expect(n.text).toMatch(/Something at home · Parent only/);
  });
});

describe("what only the counsellor reads", () => {
  beforeEach(() => {
    Object.assign(db.tables.counselling_sessions![0]!, { about: "Something at home", case_code: "", progress: "" });
    db.tables.welfare_cases = [
      { id: id(81), institution_id: SCHOOL, code: "RF-0041", student_id: KID, referred_to: "Child psychologist", why: "HIDDEN REASON", confidential: true, latest_update: "", status: "Open", opened_on: today },
      { id: id(82), institution_id: SCHOOL, code: "RF-0042", student_id: KID, referred_to: "Ophthalmologist", why: "Vision 6/12", confidential: false, latest_update: "", status: "Open", opened_on: today },
    ];
  });
  it("hides what a session is about and a confidential referral's reason from the nurse", async () => {
    expect((await call(COUNSELLOR, "GET", "/counselling")).text).toMatch(/Something at home/);
    expect(JSON.parse((await call(NURSE, "GET", "/counselling")).text).items[0].about).toBeNull();
    expect((await call(COUNSELLOR, "GET", "/referrals")).text).toMatch(/HIDDEN REASON/);
    const n = await call(NURSE, "GET", "/referrals");
    expect(n.text).not.toMatch(/HIDDEN REASON/); expect(n.text).toContain("Vision 6/12");
    expect((await call(NURSE, "POST", "/referrals", { student_id: KID, referred_to: "Doctor", why: "reason", confidential: true })).status).toBe(403);
  });
  it("lets only the counsellor write up a session, giving it a case number", async () => {
    const body = { note: "RECORDED WORDS", progress: "Watch" };
    expect((await call(NURSE, "POST", `/counselling/${SESSION}/record`, body)).status).toBe(403);
    expect((await call(COUNSELLOR, "POST", `/counselling/${SESSION}/record`, body)).status).toBe(201);
    expect(db.tables.counselling_sessions![0]).toMatchObject({ status: "Done", case_code: "CC-0001", progress: "Watch" });
    const n = await call(NURSE, "GET", "/counselling-records");
    expect(n.text).toMatch(/CC-0001/); expect(n.text).not.toMatch(/RECORDED WORDS|Something at home/);
    expect((await call(COUNSELLOR, "POST", `/counselling/${SESSION}/record`, body)).status).toBe(409);
  });
  it("downloads a counselling summary with counts and no names or notes", async () => {
    const r = await call(NURSE, "GET", "/reports/counselling-summary");
    expect(r.status).toBe(200); expect(r.text).toMatch(/Incident/);
    expect(r.text).not.toMatch(/Aadhya|PRIVATE NOTE|IR-0066|"C"/);
    expect((await call(NURSE, "GET", "/reports/__proto__")).status).toBe(404);
  });
});

describe("screening, check-in and camps", () => {
  it("refers a weak eye test to a doctor and tells only that child's parents, without the result", async () => {
    const r = await call(NURSE, "POST", "/screening", { student_id: KID, height_cm: 148, weight_kg: 39, vision: "6/12", dental: "Normal" });
    expect(r.status).toBe(201); expect(JSON.parse(r.text)).toMatchObject({ bmi: 17.8, band: "Normal", status: "Referred" });
    expect(db.tables.welfare_cases).toMatchObject([{ referred_to: "Ophthalmologist", student_id: KID }]);
    expect(db.tables.parent_messages).toMatchObject([{ guardian_id: "gp" }]);
    expect(JSON.stringify(db.tables.parent_messages)).not.toMatch(/6.12|Ophthal/);
  });
  it("does not refer for good sight, and judges it by the number", async () => {
    const { weakVision, bmiBand, byDay } = await import("./care.service");
    expect(["6/6", "6/9 both eyes", ""].map(weakVision)).toEqual([false, false, false]);
    expect(["6/12", "6 / 18 left"].map(weakVision)).toEqual([true, true]);
    expect([13, 15.1, 24].map(bmiBand)).toEqual(["Low", "Normal", "High"]);
    // 2026-11-01 is a Sunday: left out unless someone came
    expect(byDay([], "2026-11-03", 4).map((d) => d.date)).toEqual(["2026-10-31", "2026-11-02", "2026-11-03"]);
  });
  it("saves a check-in's vital signs and refuses impossible ones", async () => {
    expect((await call(NURSE, "POST", "/check-in", { student_id: KID, complaint: "Fever", treatment: "Rest", bed: 1, temperature: 986 })).status).toBe(400);
    expect((await call(NURSE, "POST", "/check-in", { student_id: KID, complaint: "Fever", treatment: "Rest", bed: 9 })).status).toBe(400);
    expect((await call(NURSE, "POST", "/check-in", { student_id: KID, complaint: "Fever", treatment: "Rest", bed: 1, temperature: 100.8, pulse: 96, spo2: 98, notes: "Parent called" })).status).toBe(201);
    expect(db.tables.medical_visits).toMatchObject([{ status: "In clinic", bed: 1, temperature: 100.8, seen_by: "Vani Nair" }]);
  });
  it("keeps camp counts honest", async () => {
    const camps = await import("./setup.service");
    const base = { name: "Dental", run_by: "Clinic", for_classes: "All classes" };
    await expect(camps.addCamp(SCHOOL, { ...base, camp_date: "2099-01-01", screened: 3, referred: 1 })).rejects.toMatchObject({ status: 400 });
    await expect(camps.addCamp(SCHOOL, { ...base, camp_date: "2026-01-01", screened: 3, referred: 4 })).rejects.toMatchObject({ status: 400 });
    await camps.addCamp(SCHOOL, { ...base, camp_date: "2026-01-01", screened: 3, referred: 1 });
    expect(db.tables.screening_camps).toMatchObject([{ code: "SC-01", institution_id: SCHOOL }]);
    expect((await camps.camps(OTHER)).items).toEqual([]);
    expect(camps.nextVisit(3, "2026-11-03")).toBe("2026-11-04");
  });
});

describe("medicines and consent", () => {
  it("never records a dose without a signed consent", async () => {
    const r = await call(NURSE, "POST", `/medication/${MED_UNSIGNED}/dose`, {});
    expect(r.status).toBe(409); expect(r.text).toMatch(/consent is not signed/);
    expect(db.tables.medication_doses ?? []).toHaveLength(0);
  });
  it("records a signed dose once, under the nurse's own name", async () => {
    expect((await call(NURSE, "POST", `/medication/${MED_SIGNED}/dose`, { given_by: "someone else" })).status).toBe(201);
    expect(db.tables.medication_doses).toMatchObject([{ medication_id: MED_SIGNED, given_by: "Vani Nair" }]);
  });
  it("is the nurse's to give: the counsellor may read but not write clinical records", async () => {
    for (const [url, body] of [[`/medication/${MED_SIGNED}/dose`, {}], ["/medication", {}], [`/consents/${CONSENT_FAKE}`, { action: "approve" }], ["/check-in", {}], [`/vaccinations/${KID}/given`, {}], ["/screening", {}]] as const) expect((await call(COUNSELLOR, "POST", url, body)).status, url).toBe(403);
    expect((await call(COUNSELLOR, "PUT", `/profiles/${KID}`, {})).status).toBe(403);
  });
  it("does not accept a consent that did not come from the parent's own sign-in", async () => {
    const r = await call(NURSE, "POST", `/consents/${CONSENT_FAKE}`, { action: "approve" });
    expect(r.status).toBe(409); expect(db.tables.parent_requests![0]!.status).toBe("Sent");
    expect(db.tables.medication_records).toHaveLength(2);
  });
  it("puts the parent's own consent on the register once, and replies without naming the medicine", async () => {
    db.tables.parent_requests![0]!.created_by = PARENT_ID;
    expect((await call(NURSE, "POST", `/consents/${CONSENT_FAKE}`, { action: "approve" })).status).toBe(200);
    expect(db.tables.medication_records![2]).toMatchObject({ medicine: "Montelukast 10 mg", consent: true, consent_by: "Lalitha Rao", student_id: KID });
    expect((await call(NURSE, "POST", `/consents/${CONSENT_FAKE}`, { action: "approve" })).status).toBe(409);
    expect(db.tables.parent_messages).toMatchObject([{ guardian_id: "gp", student_id: KID }]);
    expect(JSON.stringify(db.tables.parent_messages)).not.toMatch(/Montelukast/);
  });
});

describe("the other portals", () => {
  it("tell a teacher only the alert and what to do", async () => {
    const { alertsFor } = await import("./health-rules");
    const a = (await alertsFor(SCHOOL, [KID])).get(KID)!;
    expect(Object.keys(a).sort()).toEqual(["alert", "severe", "updated_on", "what_to_do"]);
    expect(JSON.stringify(a)).not.toMatch(/Secret|Policy|B\+/);
    expect((await alertsFor(OTHER, [KID])).size).toBe(0);
  });
  it("show a parent only their own child", async () => {
    const parent = await import("../parent/parent-school.service");
    expect(JSON.stringify(await parent.health(SCHOOL, PARENT_ID, KID))).toMatch(/peanuts/);
    await expect(parent.health(SCHOOL, STRANGER_ID, KID)).rejects.toMatchObject({ status: 404 });
    await expect(parent.health(OTHER, PARENT_ID, KID)).rejects.toMatchObject({ status: 403 });
    expect(JSON.stringify(await parent.health(SCHOOL, STRANGER_ID))).not.toMatch(/peanuts/);
  });
  it("hide health requests and their documents from school office desks", async () => {
    const desk = await import("../school/parent-extra.service");
    for (const role of ["Receptionist", "Registrar", "ClassTeacher", "Librarian", ""]) {
      expect(JSON.stringify(await desk.listRequests(SCHOOL, "app", role))).not.toMatch(/SECRET|Montelukast|Something at home/);
      await expect(desk.setRequestStatus(SCHOOL, COUNSEL_REQ, { status: "Approved" }, role)).rejects.toMatchObject({ status: 403 });
      await expect(desk.requestDocument(SCHOOL, CONSENT_FAKE, role)).rejects.toMatchObject({ status: 403 });
    }
    expect(JSON.stringify(await desk.listRequests(SCHOOL, "app", "Principal"))).toMatch(/SECRET DETAIL/);
  });
  it("close the older Student Health records to everyone but leaders, nurse and counsellor", async () => {
    const { healthRecordsOnly } = await import("../school/student-extra.service");
    for (const role of ["Librarian", "Receptionist", "ClassTeacher", "Faculty", "TransportManager", "HR", ""]) for (const kind of ["medical", "incident"]) expect(() => healthRecordsOnly(kind, role), `${role} ${kind}`).toThrow(/Health records/);
    for (const role of ["InstitutionAdmin", "Principal", "SchoolNurse", "Counsellor"]) expect(() => healthRecordsOnly("medical", role)).not.toThrow();
    expect(() => healthRecordsOnly("behaviour", "ClassTeacher")).not.toThrow();
  });
  it("keep health words out of the audit trail on the school and parent addresses too", async () => {
    const { isSensitivePath } = await import("../../lib/health-privacy");
    for (const p of ["/api/v1/health-desk/profiles/x", "/api/v1/school/health/visits", "/api/v1/parent/health/updates", "/api/v1/parent/office-requests", "/api/v1/parent/requests?student=1", "/api/v1/school/parents-mgmt/requests"]) expect(isSensitivePath(p), p).toBe(true);
    for (const p of ["/api/v1/school/fees", "/api/v1/health", "/health"]) expect(isSensitivePath(p), p).toBe(false);
  });
  it("send nothing to an assistant: the portal has none", () => {
    for (const f of fs.readdirSync(__dirname).filter((x) => !x.endsWith(".test.ts"))) expect(fs.readFileSync(path.join(__dirname, f), "utf8"), f).not.toMatch(/from "[^"]*(assist|openai|anthropic|gemini)[^"]*"/i);
  });
});

describe("the rules", () => {
  it("words a teacher's alert", async () => {
    const { alertOf } = await import("./health-rules");
    expect(alertOf({ allergies: "None", conditions: "" })).toBeNull();
    expect(alertOf({ allergies: "dust", conditions: "" })).toMatchObject({ alert: "Allergy: dust", what_to_do: "Tell the nurse" });
    expect(alertOf({ allergies: "bee stings", severe_allergy: true, care_note: "EpiPen in sick room" })).toMatchObject({ alert: "Severe allergy: bee stings", what_to_do: "EpiPen in sick room" });
  });
  it("refuses a second daily dose, a quick repeat, and a medicine not yet started or ended", async () => {
    const { doseRefusal } = await import("./health-rules");
    const at = new Date("2026-11-03T13:00:00+05:30");
    const m = { consent: true, status: "Active", until: "2026-11-07", dose_when: "12:30 daily" };
    expect(doseRefusal(m, [], at)).toBeNull();
    expect(doseRefusal({ ...m, consent: false }, [], at)).toMatch(/consent/);
    expect(doseRefusal(m, [{ given_at: "2026-11-03T09:00:00+05:30" }], at)).toMatch(/Today's dose/);
    expect(doseRefusal({ ...m, dose_when: "As needed" }, [{ given_at: "2026-11-03T09:00:00+05:30" }], at)).toBeNull();
    expect(doseRefusal({ ...m, dose_when: "As needed" }, [{ given_at: "2026-11-03T12:50:00+05:30" }], at)).toMatch(/30 minutes/);
    expect(doseRefusal({ ...m, starts: "2026-11-04" }, [], at)).toMatch(/starts/);
    expect(doseRefusal({ ...m, until: "2026-11-02" }, [], at)).toMatch(/not active/);
  });
  it("reads a parent app consent and nothing typed another way", async () => {
    const { parseConsent } = await import("./health-rules");
    expect(parseConsent("Montelukast 10 mg · once at 1 pm · 2026-11-03 to 2026-11-16 · consent given · after food")).toEqual({ medicine: "Montelukast 10 mg", dose: "once at 1 pm", from: "2026-11-03", to: "2026-11-16" });
    expect(parseConsent("Please give the tablet")).toBeNull();
    expect(parseConsent("X · y · 2026-11-16 to 2026-11-03 · consent given")).toBeNull();
  });
  it("names no diagnosis or medicine in a message to a family", async () => {
    const { visitWords } = await import("./health-notify");
    for (const s of ["In clinic", "Back to class", "Sent home", "Hospital"] as const) expect(visitWords("Aadhya", s, "10:05")).toMatch(/Aadhya|child/);
  });
  it("has a database guard for the consent as well", () => {
    const sql = fs.readFileSync(path.join(__dirname, "../../../db/migrations/132_health_portal.sql"), "utf8");
    expect(sql).toMatch(/CREATE TRIGGER medication_dose_guard BEFORE INSERT ON public\.medication_doses/);
    expect(sql).toMatch(/NOT m\.consent/);
    expect(sql).toMatch(/counselling_notes ENABLE ROW LEVEL SECURITY/);
  });
  it("takes the school from the session in every service", () => {
    const bad: string[] = [];
    for (const f of ["health-data.ts", "records.service.ts", "care.service.ts", "counselling.service.ts", "reports.service.ts", "setup.service.ts", "health.service.ts", "health-incidents.ts"]) {
      for (const part of fs.readFileSync(path.join(__dirname, f), "utf8").split(/supabaseAdmin\s*\.from\(/).slice(1)) {
        const table = part.match(/^"(\w+)"/)?.[1] ?? "?";
        if (table === "staff_notification_reads") continue; // the signed-in person's own
        if (table === "medication_doses") continue; // reached only through this school's medicines
        if (table === "student_guardians") continue; // filtered through the school's guardian, or the school's student and guardian checked first
        if (!/institution_id/.test(part.slice(0, 600))) bad.push(`${f}:${table}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
