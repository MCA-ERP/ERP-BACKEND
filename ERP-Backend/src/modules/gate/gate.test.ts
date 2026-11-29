import { describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";
import { redact } from "../../middleware/auditLogger";
import { mayCollect, codeReceivers, codeDead, gateMove, nextCode, parsePickup, sendBlock, stillShown } from "./gate-passes.service";
import { MAX_PHOTO, badgeLabel, checkPhoto, nextBadge, overstaying, watchMatch } from "./gate-visitors.service";
import { staffOverdue, visitStats } from "./gate.service";
import { gateLines, lateBlock, staffLate, staffState, studentCount } from "./gate-movement.service";
import { callList, isDrill, sentSummary } from "./gate-emergency.service";
import { materialBody, materialShown } from "./gate-passes.service";
import { portalLink } from "./gate-assist";
import { passNotice } from "../school/gate-shared";

const read = (f: string) => fs.readFileSync(path.join(__dirname, f), "utf8").replace(/\r\n/g, "\n");
const FILES = ["gate.service.ts", "gate-visitors.service.ts", "gate-passes.service.ts", "gate-movement.service.ts", "gate-emergency.service.ts"];

describe("the Visitor & Security portal stays on the signed-in person's school", () => {
  const routes = read("gate.routes.ts");

  it("only lets the Front Office & Security role in, and only when the plan has Visitors", () => {
    expect(routes).toMatch(/gateRouter\.use\(authGuard\)/);
    expect(routes).toMatch(/GATE_ROLES = \["FrontOfficeSecurity"\]/);
    expect(routes).toMatch(/gateRouter\.use\(requireRoles\(\.\.\.GATE_ROLES\)\)/);
    expect(routes).toMatch(/\(u\.modules \?\? \[\]\)\.includes\("visitors"\)/);
    expect(read("../../server.ts")).toMatch(/app\.use\("\/api\/v1\/gate", gateRouter\)/);
  });

  it("gates self-service and the assistant by the plan", () => {
    for (const p of ["payslips", "claims"]) expect(routes).toMatch(new RegExp(`"/${p}", self`));
    expect(routes).toMatch(/"\/assist\/chat", any\("school_assistant"\)/);
  });

  it("takes the school and the person from the session, never from the request", () => {
    expect(routes).toMatch(/req\.user\?\.profileId/);
    for (const f of FILES) expect(read(f)).not.toMatch(/(input|body|\bi)\.(institution|profile)_?id/i);
  });

  it("gives the gate desk no way to approve a pass or a watch-list entry", () => {
    expect(routes).not.toMatch(/gatePassAction|teacherDecide|decideWatch/);
    expect(gateMove({ status: "Pending approval", for_kind: "Student", returnable: false }, "left").from).toEqual(["Expected"]);
    expect(read("gate-passes.service.ts")).toMatch(/action: z\.enum\(\["left", "returned", "cancel"\]\)/);
  });

  it("filters every read by the school and scopes every write", () => {
    const bad: string[] = [];
    for (const f of FILES) {
      const src = read(f);
      const parts = src.split(/supabaseAdmin\s*\.from\(/).slice(1);
      for (const part of parts) {
        const table = part.match(/^"(\w+)"|^(\w+)/)?.[1] ?? "?";
        // read marks belong to the signed-in person; message templates are the platform's
        if (table === "staff_notification_reads" || table === "message_templates") continue;
        // this table has no school column: the student is first found in this school's own roster
        if (table === "student_profiles") { expect(src).toMatch(/rosterStudent\(inst, uid\.parse\(studentId\)\)[\s\S]*from\("student_profiles"\)/); continue; }
        const head = part.slice(0, 700);
        const ok = table === "institutions" ? /\.eq\("id", inst\)/.test(head) : /institution_id/.test(head);
        if (!ok) bad.push(`${f}:${table}`);
      }
      expect(parts.length).toBeGreaterThan(3);
    }
    expect(bad).toEqual([]);
  });

  it("keeps ID digits and the pickup code out of the audit log", () => {
    expect(redact({ id_last4: "1234", otp_token: "123456", name: "A" })).toEqual({ id_last4: "[REDACTED]", otp_token: "[REDACTED]", name: "A" });
  });
});

describe("visitors", () => {
  it("gives the lowest free badge, and none when all twenty are out", () => {
    expect(nextBadge([3, 5, 6, 7, 8])).toBe(1);
    expect(nextBadge([1, 2, null])).toBe(3);
    expect(nextBadge(Array.from({ length: 20 }, (_, i) => i + 1))).toBeNull();
    expect(badgeLabel(5)).toBe("V-05");
  });
  it("calls a visit overstaying after two hours or from an earlier day", () => {
    expect(overstaying("2026-11-03", "09:20", "2026-11-03", "11:40")).toBe(true);
    expect(overstaying("2026-11-03", "10:15", "2026-11-03", "11:40")).toBe(false);
    expect(overstaying("2026-11-02", "16:00", "2026-11-03", "08:00")).toBe(true);
  });
  it("blocks a listed mobile and asks about a listed name", () => {
    const list = [{ id: "1", name: "Mr. Vikram Sethi", mobile: "+91 90000 12345", reason: "r", status: "Watch list", added_on: "2026-09-12" }, { id: "2", name: "Old Name", mobile: "", reason: "r", status: "Rejected", added_on: "2026-09-12" }];
    expect(watchMatch(list, "Someone", "9000012345")?.level).toBe("blocked");
    expect(watchMatch(list, "vikram sethi", "9111111111")?.level).toBe("possible");
    expect(watchMatch(list, "Old Name", "9111111111")).toBeNull();
    expect(watchMatch([{ ...list[0], status: "Pending approval" }], "x", "9000012345")?.level).toBe("possible");
  });
  it("accepts only a real JPG or PNG within the size limit", () => {
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0]);
    expect(checkPhoto("image/jpeg", jpg).ext).toBe("jpg");
    expect(() => checkPhoto("image/png", jpg)).toThrow(/JPG or PNG/);
    expect(() => checkPhoto("image/svg+xml", Buffer.from("<svg/>"))).toThrow(/JPG or PNG/);
    expect(() => checkPhoto("image/jpeg", Buffer.alloc(MAX_PHOTO + 1, 0xff))).toThrow(/2 MB/);
    expect(() => checkPhoto("image/jpeg", Buffer.alloc(0))).toThrow();
  });
});

describe("movement, material and emergencies", () => {
  it("counts who is in school from the register, less those who left", () => {
    const c = studentCount(["a", "b", "c", "d"], [{ student_id: "a", status: "P" }, { student_id: "b", status: "L" }, { student_id: "c", status: "A" }, { student_id: "z", status: "P" }], ["b", "d"]);
    expect(c).toEqual({ in_school: 1, absent: 1, left: 2, unmarked: 1, marked: 3 });
  });
  it("says where each staff member is", () => {
    const here = { status: "P", in_time: "07:40", out_time: "" };
    expect(staffState(here, false, false)).toBe("On campus");
    expect(staffState(here, false, true)).toBe("Out on pass");
    expect(staffState(undefined, true, false)).toBe("On leave");
    expect(staffState(undefined, false, false)).toBe("Not in");
    expect(staffLate("P", "08:00")).toBe(false);
    expect(staffLate("P", "08:12")).toBe(true);
  });
  it("records a late arrival only after the bell and not in the future", () => {
    expect(lateBlock("08:24", "08:15", "09:00")).toBe("");
    expect(lateBlock("08:15", "08:15", "09:00")).toMatch(/not after/);
    expect(lateBlock("09:30", "08:15", "09:00")).toMatch(/later than now/);
  });
  it("asks when returnable material comes back, and keeps it listed until it does", () => {
    const base = { items: "2 printers", quantity: 2, going_to: "Repair shop", carried_by: "Someone" };
    expect(materialBody.safeParse({ ...base, returnable: true }).success).toBe(false);
    expect(materialBody.safeParse({ ...base, returnable: false }).success).toBe(true);
    expect(materialShown({ pass_date: "2026-01-01", status: "Left", returnable: true }, "2026-11-03")).toBe(true);
    expect(materialShown({ pass_date: "2026-01-01", status: "Left", returnable: false }, "2026-11-03")).toBe(false);
  });
  it("puts parents first on the call list and marks the emergency number", () => {
    const list = callList([{ name: "G", relation: "Guardian", phone: "9000000003" }, { name: "M", relation: "Mother", phone: "+91 90000 00002" }, { name: "F", relation: "Father", phone: "-" }], [{ name: "", phone: "9000000002" }, { name: "Aunt", phone: "9000000009" }, { name: "bad", phone: "12" }]);
    expect(list.map((c) => `${c.name}:${c.emergency}`)).toEqual(["M:true", "G:false", "Aunt:true"]);
  });
  it("knows a drill, and never says the police were called", () => {
    expect(isDrill("Evacuation drill", "Go")).toBe(true);
    expect(isDrill("Earthquake", "Earthquake drill - drop, cover, hold")).toBe(true);
    expect(isDrill("Fire", "Leave now")).toBe(false);
    expect(sentSummary(["staff", "police"], 0, 0, "100")).toContain("call the police now on 100");
    expect(sentSummary(["staff"], 0, 0, "")).toContain("no texts were sent");
  });
  it("summarises the week's visits", () => {
    const x = visitStats([{ visit_date: "2026-11-03", purpose: "Delivery", in_time: "09:00", out_time: "09:40" }, { visit_date: "2026-11-02", purpose: "Delivery", in_time: "10:00", out_time: null }, { visit_date: "2026-10-01", purpose: "Other", in_time: "10:00", out_time: null }], "2026-11-03", 7);
    expect([x.total, x.average_min, x.per.length, x.per[6].visits, x.purposes[0].visits]).toEqual([2, 40, 7, 1, 2]);
  });
  it("lets only the gate's own roles' alerts reach staff bells", () => {
    const shared = read("../school/gate-shared.ts");
    expect(shared).toMatch(/from\("gate_alerts"\)[^;]*eq\("institution_id", inst\)/);
    for (const f of ["../teacher/teacher.service.ts", "../principal/principal.service.ts", "../transport/transport-portal.service.ts", "../hr/hr-portal.service.ts", "../accounts/accounts.service.ts", "../admissions/admissions.service.ts", "../school/topbar.service.ts"]) expect(read(f)).toMatch(/openAlerts\(inst/);
  });
});

describe("student pickup", () => {
  const people = [{ relation: "Father", can_pick_up: false }, { relation: "Guardian", can_pick_up: true }, { relation: "Guardian", can_pick_up: false }];
  it("lists parents and those marked to collect; the code goes to parents", () => {
    expect(people.filter(mayCollect)).toHaveLength(2);
    expect(codeReceivers(people)).toEqual([people[0]]);
    expect(codeReceivers(people.slice(1))).toEqual([people[1]]);
  });
  it("limits how often a code is sent", () => {
    const now = Date.parse("2026-11-03T10:00:00Z");
    expect(sendBlock([], now)).toBe("");
    expect(sendBlock(["2026-11-03T09:59:30Z"], now)).toMatch(/minute/);
    expect(sendBlock(["2026-11-03T09:10:00Z", "2026-11-03T09:20:00Z", "2026-11-03T09:30:00Z", "2026-11-03T09:40:00Z", "2026-11-03T09:50:00Z"], now)).toMatch(/Too many/);
  });
  it("refuses a used, expired or over-tried code", () => {
    const now = Date.now(); const live = { expires_at: new Date(now + 60_000).toISOString(), attempts: 0, used_at: null };
    expect(codeDead(live, now)).toBe("");
    expect(codeDead({ ...live, used_at: live.expires_at }, now)).toMatch(/used/);
    expect(codeDead({ ...live, expires_at: new Date(now - 1).toISOString() }, now)).toMatch(/expired/);
    expect(codeDead({ ...live, attempts: 5 }, now)).toMatch(/Too many/);
  });
  it("reads the parent app's pickup request", () => {
    expect(parsePickup("2026-11-03 at 12:30 · Kavya Das (+91 98480 22810) · Family function")).toEqual({ date: "2026-11-03", time: "12:30", collector: "Kavya Das", phone: "+91 98480 22810", note: "Family function" });
    expect(parsePickup("collect early").note).toBe("collect early");
  });
});

describe("gate passes and movement", () => {
  it("numbers passes after the highest", () => {
    expect(nextCode("GP-S-", ["GP-S-0231", "GP-S-0233"], 230)).toBe("GP-S-0234");
    expect(nextCode("GP-M-", [], 0)).toBe("GP-M-0001");
  });
  it("lets only what comes back be returned", () => {
    expect(gateMove({ status: "Left", for_kind: "Staff", returnable: false }, "returned").to).toBe("Returned");
    expect(() => gateMove({ status: "Left", for_kind: "Student", returnable: false }, "returned")).toThrow();
    expect(() => gateMove({ status: "Left", for_kind: "Material", returnable: false }, "returned")).toThrow();
  });
  it("keeps an older pass listed only while it is still open", () => {
    const p = { pass_date: "2026-11-01", status: "Left", for_kind: "Staff", returnable: false };
    expect(stillShown(p, "2026-11-03")).toBe(true);
    expect(stillShown({ ...p, for_kind: "Student" }, "2026-11-03")).toBe(false);
    expect(stillShown({ ...p, status: "Returned" }, "2026-11-03")).toBe(false);
    expect(staffOverdue({ ...p, return_by: "11:30" }, "2026-11-03", "11:40")).toBe(true);
  });
  it("lists today's movements newest first, with returns and late arrivals", () => {
    const lines = gateLines("2026-11-03",
      [{ id: "v", visit_date: "2026-11-03", name: "A", purpose: "Delivery", in_time: "09:00", out_time: "09:30", badge_no: 4 }],
      [{ id: "m", for_kind: "Material", name: "B", code: "GP-M-0001", pass_date: "2026-11-01", out_at: "10:00", returned_at: "11:00", returned_on: "2026-11-03", status: "Returned", items: "Projector", collector_name: "" }],
      [{ id: "l", student: "C", arrived_at: "08:30", reason: "Traffic" }]);
    expect(lines.map((l) => `${l.time} ${l.movement} ${l.who}`)).toEqual(["11:00 In Material · B", "09:30 Out Visitor A (V-04)", "09:00 In Visitor A (V-04)", "08:30 In Student C"]);
  });
  it("tells parents what happened", () => {
    expect(passNotice("left", { code: "GP-S-1", name: "A", picked_up_by: "B · Aunt" }, "10:20")?.[1]).toContain("with B · Aunt at 10:20");
    expect(passNotice("returned", { code: "x", name: "y", picked_up_by: "" }, "1")).toBeNull();
  });
  it("opens only pages of this portal from the assistant", () => {
    const guide = "Visitors (/gate/visitors/visitors): Check In";
    expect(portalLink("/gate/visitors/visitors?tab=check-in", guide)).toBe(true);
    expect(portalLink("/school/fees", guide)).toBe(false);
    expect(portalLink("https://example.com/gate", guide)).toBe(false);
  });
});
