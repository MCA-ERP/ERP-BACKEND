import { describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";
import { countChange, nextAccessionAfter, nextCategoryCode } from "../school/lib.service";
import { feeReason, issueBlock, lateFine } from "../school/lib2.service";
import { mayWaive } from "../school/fees2.service";
import { callNumber, clearanceCheck, firstShelf, groupMessages, overdueList, reminderText } from "./library.service";
import { portalLink } from "./library-assist";
import { accessionOf, borrowRules, byMonth, loanState, matchMembers, receiptNo, ruleTable, stockRows } from "./library-desks.service";
import { blockedByFines, damageFine } from "../school/lib2.service";
import { PORTAL_PATHS, ROLE_PORTAL, allows, categoriesOf, pagesIn, permissionsOf, type Category } from "../school/role-category.service";

const read = (f: string) => fs.readFileSync(path.join(__dirname, f), "utf8").replace(/\r\n/g, "\n");

describe("the Library portal stays on the signed-in person's school", () => {
  const routes = read("library.routes.ts");

  it("only lets the Librarian in, and only when the plan has the Library", () => {
    expect(routes).toMatch(/libraryRouter\.use\(authGuard\)/);
    expect(routes).toMatch(/LIBRARY_ROLES = \["Librarian"\]/);
    expect(routes).toMatch(/libraryRouter\.use\(requireRoles\(\.\.\.LIBRARY_ROLES\)\)/);
    expect(routes).toMatch(/\(u\.modules \?\? \[\]\)\.includes\("library"\)/);
    expect(read("../../server.ts")).toMatch(/app\.use\("\/api\/v1\/library", libraryRouter\)/);
  });

  it("gates self-service, exit clearance and the assistant by the plan", () => {
    for (const p of ["payslips", "claims"]) expect(routes).toMatch(new RegExp(`"/${p}", self`));
    expect(routes).toMatch(/"\/exit-clearance", any\("hr_payroll"\)/);
    expect(routes).toMatch(/"\/assist\/chat", any\("school_assistant"\)/);
  });

  it("takes the school and the person from the session, never from the request", () => {
    expect(routes).toMatch(/req\.user\?\.profileId/);
    expect(read("library.service.ts")).not.toMatch(/(input|body|\bi)\.(institution|profile)_?id/i);
  });

  it("cannot set a copy to Issued by hand, and changes only the desk's own rules", () => {
    expect(routes).not.toMatch(/saveSettings/);
    expect(routes).toMatch(/status: z\.enum\(\["Available", "Reference only", "Damaged", "Lost"\]\)/);
    expect(read("library-desks.service.ts")).toMatch(/late_student: n\(0, 1000\)[\s\S]{0,220}fine_limit[\s\S]{0,40}\.strict\(\)/);
  });

  it("filters every read by the school and scopes every write", () => {
    const bad: string[] = [];
    const src = read("library.service.ts") + read("library-desks.service.ts") + read("library-data.ts");
    const parts = src.split(/supabaseAdmin\s*\.from\(/).slice(1);
    for (const part of parts) {
      const table = part.match(/^"(\w+)"|^(\w+)/)?.[1] ?? "?";
      // reached only through the guardian, who must belong to this school
      if (table === "student_guardians") { expect(part.slice(0, 700)).toMatch(/eq\("guardians\.institution_id", inst\)/); continue; }
      if (table === "staff_notification_reads") continue; // read marks belong to the signed-in person
      // no school column of its own: only the exits already read for this school are asked for
      if (table === "hr_clearance") { expect(src).toMatch(/from\("hr_exits"\)[^;]*eq\("institution_id", inst\)[\s\S]*from\("hr_clearance"\)[^;]*in\("exit_id", ex\.map/); continue; }
      // every message row carries the school
      if (table === "parent_messages" && /^"parent_messages"\)\.insert\(msgs\)/.test(part)) { expect(src).toMatch(/msgs\.push\(\{ institution_id: inst,/); continue; }
      if (table === "lib_staff_reminders" && /^"lib_staff_reminders"\)\.insert\(rows\)/.test(part)) { expect(src).toMatch(/rows\.push\(\{ institution_id: inst,/); continue; }
      if (!/institution_id/.test(part.slice(0, 700))) bad.push(table);
    }
    expect(parts.length).toBeGreaterThan(8);
    expect(bad).toEqual([]);
  });
});

describe("accession numbers, categories and copies", () => {
  it("numbers copies on from the school's highest, starting at 10001", () => {
    expect(nextAccessionAfter([])).toBe(10001);
    expect(nextAccessionAfter(["10003", "10084", "10010"])).toBe(10085);
  });
  it("gives categories running codes", () => {
    expect(nextCategoryCode([])).toBe("C01");
    expect(nextCategoryCode(["C01", "C13", ""])).toBe("C14");
  });
  it("makes the spine label from the class number, author and shelf", () => {
    expect(callNumber("823", "Rabindranath Tagore", "Gitanjali")).toBe("823 TAG");
    expect(callNumber("500", "", "Atlas")).toBe("500 ATL");
    expect(firstShelf("A1–A4")).toBe("A1");
    expect(firstShelf("C4")).toBe("C4");
  });
  it("moves a book's counts with the condition of its copy", () => {
    expect(countChange("Issued", "Available")).toEqual({ copies: 0, available: 1 });
    expect(countChange("Issued", "Lost")).toEqual({ copies: -1, available: 0 });
    expect(countChange("Available", "Damaged")).toEqual({ copies: 0, available: -1 });
    expect(countChange("Lost", "Available")).toEqual({ copies: 1, available: 1 });
  });
});

describe("circulation rules", () => {
  it("issues reference copies only when the school allows it", () => {
    expect(issueBlock("Available", "Read in library only")).toBeNull();
    expect(issueBlock("Reference only", "Read in library only")).toMatch(/reference copy/);
    expect(issueBlock("Reference only", "Can be issued")).toBeNull();
    expect(issueBlock("Damaged", "Can be issued")).toMatch(/damaged/);
    expect(issueBlock("Issued", "Can be issued")).toMatch(/already issued/);
  });
  it("charges by the day, capped at the book's price when the school says so", () => {
    expect(lateFine("2026-10-24", "2026-11-03", 2, 350, "Up to the book's price")).toEqual({ days: 10, amount: 20 });
    expect(lateFine("2026-01-01", "2026-11-03", 5, 100, "Up to the book's price").amount).toBe(100);
    expect(lateFine("2026-01-01", "2026-11-03", 5, 100, "No limit").amount).toBeGreaterThan(100);
    expect(lateFine("2026-11-10", "2026-11-03", 2, 100, "No limit")).toEqual({ days: 0, amount: 0 });
  });
  it("lists overdue loans longest first with the fine so far", () => {
    const loans = [
      { id: "a", status: "Overdue", due_on: "2026-11-01", kind: "Student", book_id: "b" },
      { id: "b", status: "Overdue", due_on: "2026-10-24", kind: "Staff", book_id: "b" },
      { id: "c", status: "Returned", due_on: "2026-10-01", kind: "Student", book_id: "b" },
      { id: "d", status: "Issued", due_on: "2026-11-03", kind: "Student", book_id: "b" },
    ];
    const out = overdueList(loans, "2026-11-03", { late_student: 2, late_staff: 5, max_fine: "No limit" }, new Map());
    expect(out.map((x) => [x.id, x.amount])).toEqual([["b", 50], ["a", 4]]);
  });
});

describe("the desks", () => {
  it("reads a scanned barcode or a typed accession number", () => {
    expect(accessionOf(" BG10004 ")).toBe("10004");
    expect(accessionOf("10004")).toBe("10004");
  });
  it("finds a member by card first, then by name", () => {
    const list = [{ code: "LC-20260140", name: "Aarav Iyer" }, { code: "LC-20200214", name: "Aarav Reddy" }];
    expect(matchMembers(list, "lc20260140").map((m) => m.name)).toEqual(["Aarav Iyer"]);
    expect(matchMembers(list, "aarav")).toHaveLength(2);
    expect(matchMembers(list, "a")).toEqual([]);
  });
  it("marks loans overdue, due soon or on loan", () => {
    expect(loanState("2026-11-02", "2026-11-03", 2)).toBe("Overdue");
    expect(loanState("2026-11-05", "2026-11-03", 2)).toBe("Due soon");
    expect(loanState("2026-11-06", "2026-11-03", 2)).toBe("On loan");
  });
  it("blocks new issues only past the school's unpaid limit", () => {
    expect(blockedByFines(2, { block_unpaid: true, fine_limit: null })).toBe(true);
    expect(blockedByFines(100, { block_unpaid: true, fine_limit: 100 })).toBe(false);
    expect(blockedByFines(101, { block_unpaid: true, fine_limit: 100 })).toBe(true);
    expect(blockedByFines(500, { block_unpaid: false, fine_limit: null })).toBe(false);
  });
  it("charges a damaged book its share of the price", () => { expect(damageFine(350, 50)).toBe(175); expect(damageFine(0, 50)).toBe(0); });
  it("words the rules the desk works by", () => {
    const t = ruleTable({ max_fine: "Up to the book's price", renewals: 1, renew_days: 7, damaged_pct: 50, lost_rule: "Book price + ₹50 processing", ref_rule: "Read in library only" });
    expect(t.find((r) => r.rule === "Renewal")!.applies).toBe("Once, for 7 more days, only before the due date");
    expect(borrowRules({ lim_low: 3, lim_high: 3, lim_staff: 5, days_student: 14, days_staff: 30 }).students).toBe("3");
    expect(borrowRules({ lim_low: 1, lim_high: 2, lim_staff: 5, days_student: 14, days_staff: 30 }).students).toBe("1 to 2");
  });
  it("numbers receipts after their fine", () => { expect(receiptNo("LF-4047")).toBe("LR-4047"); });
  it("counts issues by month, the current one as part", () => {
    const m = byMonth(["2026-07-02", "2026-11-01", "2026-11-02"], "2026-11-03");
    expect(m.map((x) => [x.label, x.issued, x.partial])).toEqual([["Jul", 1, false], ["Aug", 0, false], ["Sept", 0, false], ["Oct", 0, false], ["Nov", 2, true]].map(([l, n, p]) => [expect.stringContaining(String(l).slice(0, 3)), n, p]));
  });
  it("adds up stock by category, counting copies without a number", () => {
    const [row] = stockRows([{ id: "b", category: "Fiction", copies: 3, available: 2, price: 100 }], [{ book_id: "b", status: "Issued" }, { book_id: "b", status: "Lost" }]);
    expect(row).toMatchObject({ titles: 1, copies: 4, available: 2, issued: 1, lost: 1, value: 300 });
  });
});

describe("role categories only narrow", () => {
  const c = (over: Partial<Category>): Category => ({ id: "1", name: "A", designations: [], view: [], edit: [], staff: [], ...over });
  it("includes people by name or designation and adds their pages up", () => {
    const mine = categoriesOf([c({ staff: ["p"], view: ["fees/a"] }), c({ id: "2", designations: ["Accountant"], view: ["hr/b"], edit: ["hr/b"] }), c({ id: "3", staff: ["q"] })], { id: "p", designation: "accountant" });
    expect(mine.map((x) => x.id)).toEqual(["1", "2"]);
    expect(permissionsOf(mine)).toEqual({ view: ["fees/a", "hr/b"], edit: ["hr/b"] });
  });
  const desk = { view: ["gate:visitors/visitors", "gate:passes/gate-passes", "front-office/enquiry-desk"], edit: ["gate:visitors/visitors", "front-office/enquiry-desk"] };
  it("leaves a portal alone unless the category names its pages", () => {
    const schoolOnly = { view: ["front-office/enquiry-desk"], edit: [] };
    expect(pagesIn(schoolOnly, "gate")).toBeNull();
    expect(allows(schoolOnly, "gate", "gate", "/passes/students")).toBe(true);
    expect(pagesIn(desk, "gate")!.view).toEqual(["visitors/visitors", "passes/gate-passes"]);
    expect(pagesIn(desk, "")!.view).toEqual(["front-office/enquiry-desk"]);
  });
  it("lets a portal user change only what they may edit there", () => {
    expect(allows(desk, "gate", "gate", "/visitors/check-in")).toBe(true);
    expect(allows(desk, "gate", "gate", "/passes/students")).toBe(false);
    expect(allows(desk, "gate", "gate", "/something-new")).toBe(false);
    expect(allows(desk, "gate", "gate", "/help/tickets")).toBe(true);
    expect(allows(desk, "gate", "gate", "/claims")).toBe(true);
    expect(allows(desk, "school", "gate", "/visitors/list")).toBe(true);
    expect(allows(desk, "school", "gate", "/fees/collect")).toBe(false);
  });
  it("splits the library's loans between the issue and return desks", () => {
    const issueOnly = { view: ["library:issue/issue-books"], edit: ["library:issue/issue-books"] };
    expect(allows(issueOnly, "library", "library", "/issues")).toBe(true);
    const returnsOnly = { view: ["library:returns/return-renew"], edit: ["library:returns/return-renew"] };
    expect(allows(returnsOnly, "library", "library", "/issues")).toBe(false);
    expect(allows(returnsOnly, "library", "library", "/issues/1/return")).toBe(true);
    expect(allows(returnsOnly, "library", "library", "/fines/1")).toBe(false);
  });
  it("keeps School routes as before for School portal users, and own work open", () => {
    const fees = { view: ["fees/fee-collection"], edit: ["fees/fee-collection"] };
    expect(allows(fees, "school", undefined, "/fees/collect")).toBe(true);
    expect(allows(fees, "school", undefined, "/hr/employees")).toBe(false);
    expect(allows(fees, "school", undefined, "/claims/1")).toBe(false);
    expect(allows(fees, "school", undefined, "/me/leave")).toBe(true);
    expect(allows(fees, "school", undefined, "/settings2/role-categories")).toBe(false);
  });
  it("knows every staff portal's login role and guards each portal router", () => {
    expect([...new Set(Object.values(ROLE_PORTAL))].sort()).toEqual(Object.keys(PORTAL_PATHS).sort());
    for (const p of Object.keys(PORTAL_PATHS)) expect(read(`../${p}/${p}.routes.ts`)).toContain(`${p}Router.use(categoryGate("${p}"))`);
  });
  it("covers every change each portal's router offers", () => {
    const open = /^(me|help|claims|notifications|assist|profile|leave|checkin|appraisal|feedback|calendar|payslips)$/;
    const missing: string[] = [];
    for (const [p, map] of Object.entries(PORTAL_PATHS)) {
      for (const m of read(`../${p}/${p}.routes.ts`).matchAll(new RegExp(`${p}Router\\.(?:post|put|patch|delete)\\(\\s*"/([a-z0-9-]+)`, "g"))) if (!open.test(m[1]!) && !map[m[1]!]) missing.push(`${p}:${m[1]}`);
    }
    expect([...new Set(missing)]).toEqual([]);
  });
});

describe("fines, reminders and clearance", () => {
  it("names a library fine so Fee & Finance and the books can tell it apart", () => {
    expect(feeReason("LF-4054", "Late return · 6 days")).toBe("Library fine LF-4054 · Late return · 6 days");
    expect(feeReason("LF-4054", "x".repeat(100)).length).toBe(80);
  });
  it("follows the school's waiver rule", () => {
    expect(mayWaive("Principal", "Librarian")).toBe(false);
    expect(mayWaive("School admin", "InstitutionAdmin")).toBe(true);
  });
  it("words overdue and due-today reminders", () => {
    const l = { member: "Aarav", book: "Wings of Fire", acc_no: "10002", due_on: "2026-11-01" };
    expect(reminderText(l, 4, "2026-11-03")).toContain("was due on 1 Nov");
    expect(reminderText(l, 4, "2026-11-03")).toContain("₹4");
    expect(reminderText(l, 0, "2026-11-01")).toContain("due today");
  });
  it("shows one sent line per kind of reminder a day", () => {
    const m = (student_id: string, status: string) => ({ sent_on: "2026-11-03", created_at: "2026-11-03T08:00:00Z", subject: "Library book due today", body: `for ${student_id}`, channel: "App", status, student_id });
    const [row] = groupMessages([m("a", "Delivered"), m("b", "Read"), m("c", "Held")]);
    expect(row).toMatchObject({ to: "Members with books due today", message: "Your library book is due today", sent: 3, delivered: 2, status: "Partly delivered" });
  });
  it("describes what a leaver still owes", () => {
    expect(clearanceCheck({ books: 0, fines: 0 })).toBe("0 books out");
    expect(clearanceCheck({ books: 1, fines: 40 })).toBe("1 book out · ₹40 unpaid");
  });
  it("offers only the portal's own pages from the assistant", () => {
    const guide = "Fines (/library/fines/fines): Fine Collection";
    expect(portalLink("/library/fines/fines?tab=collection", guide)).toBe(true);
    expect(portalLink("/school/library", guide)).toBe(false);
    expect(portalLink("https://x.example/library", guide)).toBe(false);
  });
});
