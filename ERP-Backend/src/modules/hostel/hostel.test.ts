import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_RULES, bedRefusal, dueAt, isOverdue, outingRefusal, parseApplication, parseLeave, rulesIn, sexOf } from "./hostel-rules";
import { allergyOf, allocationIn, applicationWords, bedName, hostelDues, nextRoomCodes, vacateIn } from "./rooms.service";
import { recordIn, lateBack } from "./leave.service";
import { average, dietOf, planStarts } from "./mess.service";
import { byUrgency, inOrder, newComplaint, weekStart } from "./complaints.service";
import { byCategory } from "./reports.service";
import { portalLink } from "./hostel-assist";
import { addMess, buildLines, messKey } from "../school/fees.service";
import { blockedItem } from "../school/campus.service";
import { gateMove } from "../gate/gate-passes.service";
import { HR_MAY_CREATE } from "../school/staff-roles";

const read = (f: string) => fs.readFileSync(path.join(__dirname, f), "utf8");
const ID = "11111111-1111-4111-8111-111111111111";

describe("who may open the Hostel portal", () => {
  const routes = read("hostel.routes.ts");
  it("lets only the warden in, and only when the plan has the Hostel or Cafeteria", () => {
    expect(read("hostel-rules.ts")).toMatch(/HOSTEL_ROLES = \[WARDEN\]/);
    expect(routes).toContain("hostelRouter.use(authGuard);");
    expect(routes).toContain("requireRoles(...HOSTEL_ROLES)");
    expect(routes).toContain('["hostel", "cafeteria"].some');
  });
  it("keeps rooms, beds, residents and complaints to the Hostel module", () => {
    const open = routes.split("\n").filter((l) => /^hostelRouter\.(get|post|put|patch)\("\/(hostels|floor-plan|rooms|beds|allocation|applications|allocations|residents|room-changes|vacate|parent-requests|outings|complaints|reports|rules)/.test(l));
    expect(open.length).toBeGreaterThan(20);
    for (const line of open) expect(line).toContain(", rooms,");
  });
  it("takes the school only from the signed-in account", () => {
    expect(routes).toContain("requireInstitutionId(req,");
    expect(routes).not.toMatch(/req\.body\.institution_id/);
  });
  it("records reads that can show a health alert", () => {
    for (const p of ['"/residents"', '"/residents/:id"', '"/meal-count"', '"/canteen/card/:id"', '"/applications"']) expect(routes.split("\n").find((l) => l.startsWith(`hostelRouter.get(${p}`))).toContain("seen");
  });
  it("may be given to a warden by HR", () => expect(HR_MAY_CREATE).toContain("HostelWarden"));
  it("offers the assistant only the portal's own pages", () => {
    const guide = "Floor Plan (/hostel/hostels/hostels)";
    expect(portalLink("/hostel/hostels/hostels?tab=floor-plan", guide)).toBe(true);
    expect(portalLink("/school/hostel", guide)).toBe(false);
    expect(portalLink("https://example.com/hostel", guide)).toBe(false);
  });
});

describe("who may sleep where", () => {
  it("keeps boys and girls hostels apart", () => {
    expect(bedRefusal("Boys", "Male", false)).toBeNull();
    expect(bedRefusal("Girls", "female", false)).toBeNull();
    expect(bedRefusal("Boys", "Female", false)).toMatch(/boys hostel/);
    expect(bedRefusal("Girls", "", false)).toMatch(/girls hostel/);
    expect(sexOf("Other")).toBe("");
  });
  it("gives nobody a blocked room or a hostel with no rule set", () => {
    expect(bedRefusal("Boys", "Male", true)).toMatch(/blocked/);
    expect(bedRefusal("", "Male", false)).toMatch(/Set whether/);
  });
  it("names beds by room and letter and numbers new rooms after the last one", () => {
    expect(bedName("B-101", 2)).toBe("B-101-B");
    expect(nextRoomCodes(["B-301", "B-308", "B-401x"], "B", 3, 2)).toEqual(["B-309", "B-310"]);
    expect(nextRoomCodes(["B-301"], "B", 4, 2)).toEqual(["B-401", "B-402"]);
    expect(() => nextRoomCodes(["B-399"], "B", 3, 1)).toThrow(/99/);
  });
  it("asks for nothing it was not offered when allocating", () => {
    expect(allocationIn.safeParse({ student_id: ID, bed_id: ID }).success).toBe(true);
    expect(allocationIn.safeParse({ student_id: ID, bed_id: ID, institution_id: ID }).success).toBe(false);
  });
  it("is held by the database too", () => {
    const sql = fs.readFileSync(path.join(__dirname, "../../../db/migrations/133_hostel_portal.sql"), "utf8");
    expect(sql).toContain("FOR UPDATE OF r");
    expect(sql).toContain("CREATE TRIGGER hostel_alloc_guard");
    expect(sql).toContain("CREATE TRIGGER hostel_room_guard");
    for (const t of ["hostel_mess_bills", "hostel_applications", "hostel_room_changes", "mess_feedback"]) expect(sql).toContain(`ALTER TABLE public.${t} ENABLE ROW LEVEL SECURITY`);
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.canteen_charge\(UUID, UUID, TEXT, INTEGER\) FROM PUBLIC, anon, authenticated/);
    // CI applies every migration to a plain Postgres, which has no Supabase roles: each such statement is guarded
    for (const line of sql.split("\n").filter((l) => /^(REVOKE|GRANT)\b.*\b(anon|authenticated|service_role)\b/.test(l))) expect(line).toBe("");
  });
});

describe("outings, home leave and vacating", () => {
  const rules = DEFAULT_RULES;
  it("keeps outings to the school's day and hours", () => {
    expect(outingRefusal(rules, { from: "2026-11-08", out: "10:00", back_on: "2026-11-08", back: "17:00" })).toBeNull();
    expect(outingRefusal(rules, { from: "2026-11-09", out: "10:00", back_on: "2026-11-09", back: "17:00" })).toMatch(/sundays/);
    expect(outingRefusal(rules, { from: "2026-11-08", out: "09:00", back_on: "2026-11-08", back: "17:00" })).toMatch(/10:00/);
    expect(outingRefusal(rules, { from: "2026-11-08", out: "10:00", back_on: "2026-11-09", back: "17:00" })).toMatch(/home leave/);
  });
  it("needs the parent's consent", () => {
    const body = { student_id: ID, kind: "Home leave", from: "2026-11-08", out: "10:00", back_on: "2026-11-09", back: "18:00", reason: "Wedding", collector: "Father", guardian_id: ID };
    expect(recordIn.safeParse({ ...body, consent: true }).success).toBe(true);
    expect(recordIn.safeParse({ ...body, consent: false }).success).toBe(false);
    expect(recordIn.safeParse(body).success).toBe(false);
  });
  it("reads the parent app's request, and only one that carries consent", () => {
    expect(parseLeave("Home leave · 2026-11-07 10:00 to 2026-11-08 18:00 · Mr. Rao, father · consent given · wedding")).toMatchObject({ kind: "Home leave", back: "18:00", collector: "Mr. Rao, father", note: "wedding" });
    expect(parseLeave("Home leave · 2026-11-07 10:00 to 2026-11-08 18:00 · Mr. Rao")).toBeNull();
  });
  it("flags a resident who is not back", () => {
    expect(lateBack({ status: "Out", back_on: "2026-11-08", back_by: "18:00" }, "2026-11-08", "18:30")).toBe(true);
    expect(lateBack({ status: "Out", back_on: "2026-11-09", back_by: "18:00" }, "2026-11-08", "23:00")).toBe(false);
    expect(lateBack({ status: "Returned", back_on: "2026-11-01", back_by: "" }, "2026-11-08", "10:00")).toBe(false);
  });
  it("lets a resident's gate pass come back, and no other student pass", () => {
    expect(gateMove({ status: "Left", for_kind: "Student", returnable: true }, "returned")).toEqual({ from: ["Left"], to: "Returned" });
    expect(() => gateMove({ status: "Left", for_kind: "Student", returnable: false }, "returned")).toThrow();
  });
  it("vacates only after inspection, keys and dues", () => {
    const body = { student_id: ID, left_on: "2026-11-03", reason: "Becoming a day scholar", inspected: true, keys: true, dues: true };
    expect(vacateIn.safeParse(body).success).toBe(true);
    for (const k of ["inspected", "keys", "dues"]) expect(vacateIn.safeParse({ ...body, [k]: false }).success).toBe(false);
    expect(hostelDues([{ key: "T1:hostel", due: 100 }, { key: "M2026-11:mess", due: 50 }, { key: "T1:fees", due: 999 }, { key: "T1:late", due: 5 }])).toBe(150);
  });
});

describe("applications, diets and the mess", () => {
  it("reads a parent's application", () => {
    const d = "Weekly boarding · from Term 3 · Twin room · Vegetarian · home: Khammam · lactose intolerant";
    expect(parseApplication(d)).toEqual({ boarding: "Weekly boarding", from: "Term 3", room: "Twin room", food: "Vegetarian", home_town: "Khammam", note: "lactose intolerant" });
    expect(applicationWords("Weekly boarding · from Term 3 · Twin room · Vegetarian")).toBe("Weekly boarding from Term 3 · twin room · vegetarian");
  });
  it("tells the mess only the food allergy", () => {
    expect(allergyOf("Severe allergy: peanuts · Asthma")).toBe("Allergy: peanuts");
    expect(allergyOf("Epilepsy")).toBe("");
  });
  it("counts diets by plan name", () => {
    expect([dietOf("Veg"), dietOf("Non-veg"), dietOf("Jain"), dietOf("")]).toEqual(["Veg", "Non-veg", "Jain", "No plan"]);
  });
  it("starts a new plan on the first of a coming month", () => {
    expect(planStarts("2026-11-30")).toEqual(["2026-12-01", "2027-01-01"]);
    expect(average([{ rating: 4 }, { rating: 3 }])).toBe(3.5);
    expect(average([])).toBeNull();
  });
  it("adds a month's mess charge to its term and to what is due", () => {
    const set = { terms: [40, 35, 25], late_enabled: false } as never;
    const due = ["2026-04-10", "2026-10-10", "2027-01-10"];
    const b = addMess(buildLines({ fees: 0, transport: 0, hostel: 100 }, set, due, new Map(), false, "2026-11-30"), [{ month: "2026-11", plan_name: "Veg", amount: 6500 }], due, new Map(), "2026-11-30");
    expect(b.lines.find((l) => l.key === messKey("2026-11"))).toMatchObject({ amount: 6500, due: 6500, term: 2, label: "Hostel mess, Nov 2026" });
    expect(b.terms[1]!.due).toBe(35 + 6500);
    const paid = addMess(buildLines({ fees: 0, transport: 0, hostel: 0 }, set, due, new Map(), false, "2026-11-30"), [{ month: "2026-11", plan_name: "Veg", amount: 6500 }], due, new Map([[messKey("2026-11"), 6500]]), "2026-11-30");
    expect(paid.lines).toHaveLength(0);
    expect(paid.terms[1]!.status).toBe("Paid");
    expect(messKey("2026-11").length).toBeLessThanOrEqual(20);
  });
  it("blocks at the counter what the parent or the health record blocks", () => {
    expect(blockedItem({ name: "Peanut chikki", peanuts: true }, ["Peanuts"])).toBe(true);
    expect(blockedItem({ name: "Chikki", peanuts: true }, ["Peanuts"])).toBe(true);
    expect(blockedItem({ name: "Samosa", peanuts: false }, ["Samosas"])).toBe(true);
    expect(blockedItem({ name: "Fruit bowl", peanuts: false }, ["Peanuts"])).toBe(false);
  });
});

describe("complaints", () => {
  const at = "2026-11-03T06:40:00.000Z";
  it("gives urgent ones 12 hours and the rest 48", () => {
    expect(dueAt(at, true)).toBe("2026-11-03T18:40:00.000Z");
    expect(dueAt(at, false)).toBe("2026-11-05T06:40:00.000Z");
    expect(isOverdue({ status: "Open", raised_on: "2026-11-03", raised_at: at, urgent: true }, new Date("2026-11-03T19:00:00Z"))).toBe(true);
    expect(isOverdue({ status: "Open", raised_on: "2026-11-03", raised_at: at }, new Date("2026-11-03T19:00:00Z"))).toBe(false);
    expect(isOverdue({ status: "Resolved", raised_on: "2026-01-01" }, new Date("2026-11-03T19:00:00Z"))).toBe(false);
  });
  it("lists unassigned ones first and acts on overdue ones first", () => {
    const c = (id: string, status: string, hoursAgo: number, urgent = false) => ({ id, status, raised_on: "2026-11-03", raised_at: new Date(Date.parse(at) - hoursAgo * 3600000).toISOString(), due_at: null, urgent });
    const list = [c("done", "Resolved", 1), c("work", "In progress", 60), c("new", "Open", 1)];
    expect(inOrder(list).map((x) => x.id)).toEqual(["new", "work", "done"]);
    expect(byUrgency(list, new Date(at)).map((x) => x.id)).toEqual(["work", "new"]);
    expect(weekStart("2026-11-08")).toBe("2026-11-02");
    expect(byCategory([{ category: "Wi-Fi" }, { category: "Electrical" }, { category: "Wi-Fi" }])[0]).toEqual({ category: "Wi-Fi", count: 2 });
  });
  it("takes only the listed categories", () => {
    expect(newComplaint.safeParse({ student_id: ID, category: "Wi-Fi", issue: "Slow after nine" }).success).toBe(true);
    expect(newComplaint.safeParse({ student_id: ID, category: "Other thing", issue: "Slow" }).success).toBe(false);
    expect(rulesIn.safeParse({ ...DEFAULT_RULES, outing_to: "09:00" }).success).toBe(false);
  });
});
