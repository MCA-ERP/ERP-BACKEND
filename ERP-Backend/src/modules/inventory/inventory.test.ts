import fs from "fs";
import path from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** A very small stand-in for the database: one items table, with the same "write only if unchanged" filters the real one has. */
const db = vi.hoisted(() => ({ rows: [] as { id: string; institution_id: string; in_stock: number }[], writes: 0 }));
vi.mock("../../../db/client", () => ({
  supabaseAdmin: {
    from: () => {
      const where: [string, unknown][] = []; let set: Partial<{ in_stock: number }> | null = null;
      const match = () => db.rows.filter((r) => where.every(([k, v]) => (r as unknown as Record<string, unknown>)[k] === v));
      const q = {
        select: () => (set ? Promise.resolve().then(() => { const hit = match(); for (const r of hit) { Object.assign(r, set); db.writes++; } return { data: hit.map((r) => ({ id: r.id })), error: null }; }) : q),
        update: (v: Partial<{ in_stock: number }>) => { set = v; return q; },
        eq: (k: string, v: unknown) => { where.push([k, v]); return q; },
        maybeSingle: () => Promise.resolve().then(() => { const r = match()[0]; return { data: r ? { ...r } : null, error: null }; }),
      };
      return q;
    },
  },
}));

import { amountIn, depreciated, depreciationRate, heldBy, moveStock, place, takeStock, withGst } from "../school/inv-shared";
import { contractState, repairTotals, serviceState } from "./assets.service";
import { dailyStoreMoney, parentCollect, requestValue } from "../school/store-money";
import { isKit, isUniform, kitType, orderState, sizeIn } from "./store.service";
import { billState, clearanceCheck, depreciationRows, ledger, priceIndex, stockState, stockTotals, sumBy } from "./inventory.service";
import { portalLink } from "./inventory-assist";

const read = (f: string) => fs.readFileSync(path.join(__dirname, f), "utf8").replace(/\r\n/g, "\n");

describe("the Inventory portal stays on the signed-in person's school", () => {
  const routes = read("inventory.routes.ts");

  it("only lets the Store & Assets In-charge in, and only when the plan has Inventory", () => {
    expect(routes).toMatch(/inventoryRouter\.use\(authGuard\)/);
    expect(routes).toMatch(/STORE_ROLES = \["StoreIncharge"\]/);
    expect(routes).toMatch(/inventoryRouter\.use\(requireRoles\(\.\.\.STORE_ROLES\)\)/);
    expect(routes).toMatch(/\(u\.modules \?\? \[\]\)\.includes\("inventory"\)/);
    expect(read("../../server.ts")).toMatch(/app\.use\("\/api\/v1\/inventory", inventoryRouter\)/);
  });

  it("gates self-service, exit clearance and the assistant by the plan", () => {
    for (const p of ["payslips", "claims"]) expect(routes).toMatch(new RegExp(`"/${p}", self`));
    expect(routes).toMatch(/"\/exit-clearance", any\("hr_payroll"\)/);
    expect(routes).toMatch(/"\/assist\/chat", any\("school_assistant"\)/);
  });

  it("has no route that approves a large purchase, pays a bill or corrects stock", () => {
    for (const fn of ["iv.decideOrder", "iv.decideRequest", "decideExpense", "decideAdjustment"]) expect(routes).not.toContain(fn);
    expect(read("inventory.service.ts")).toMatch(/if \(x\.needs_principal\) throw new HttpError\(403/);
  });

  it("takes the school from the session, and scopes every change by school", () => {
    expect(routes).toMatch(/requireInstitutionId/);
    for (const f of ["inventory.service.ts", "store.service.ts", "assets.service.ts", "../school/inv-shared.ts", "../school/store-money.ts"]) {
      const s = read(f); const re = /supabaseAdmin\.from\("(\w+)"\)\.(update|delete)\(/g; let m: RegExpExecArray | null;
      while ((m = re.exec(s))) expect(s.slice(m.index, s.indexOf(";", m.index)), `${f}: ${m[1]}`).toContain("institution_id");
    }
  });
});

describe("stock changes", () => {
  beforeEach(() => { db.rows = [{ id: "a", institution_id: "s1", in_stock: 5 }, { id: "b", institution_id: "s1", in_stock: 1 }]; db.writes = 0; });

  it("never goes below zero when many people issue at once", async () => {
    const results = await Promise.allSettled(Array.from({ length: 9 }, () => moveStock("s1", "a", -1)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(5);
    expect(db.rows[0]!.in_stock).toBe(0);
  });

  it("loses no change when stock comes in and goes out together", async () => {
    await Promise.all([moveStock("s1", "a", 10), moveStock("s1", "a", -3), moveStock("s1", "a", 4), moveStock("s1", "a", -2)]);
    expect(db.rows[0]!.in_stock).toBe(14);
  });

  it("cannot touch another school's item", async () => {
    await expect(moveStock("s2", "a", -1)).rejects.toThrow("Item not found");
    expect(db.writes).toBe(0);
  });

  it("puts back what it took when one line of a bill cannot be filled", async () => {
    await expect(takeStock("s1", [{ item_id: "a", qty: 2 }, { item_id: "b", qty: 3 }])).rejects.toThrow("Only 1 in stock");
    expect(db.rows.map((r) => r.in_stock)).toEqual([5, 1]);
  });
});

describe("the store's rules", () => {
  it("reads the purchase limit the School Admin typed", () => {
    expect(amountIn("Principal (above ₹25,000)")).toBe(25000);
    expect(amountIn("School admin (above ₹1 lakh)")).toBe(100000);
    expect(amountIn("Principal above Rs. 40000")).toBe(40000);
    expect(amountIn("Principal")).toBeNull();
  });

  it("names the stock state", () => {
    expect(stockState({ in_stock: 0, reorder_at: 0 })).toBe("Out of stock");
    expect(stockState({ in_stock: 5, reorder_at: 5 })).toBe("Low stock");
    expect(stockState({ in_stock: 6, reorder_at: 5 })).toBe("In stock");
    expect(stockTotals([{ in_stock: 0, reorder_at: 1, unit_price: 10, category: "A" }, { in_stock: 3, reorder_at: 5, unit_price: 20, category: "A" }])).toEqual({ items: 2, categories: 1, value: 60, low: 1, out: 1 });
  });

  it("works the stock card back from what is on the shelf", () => {
    const x = ledger(195, [{ date: "2026-11-02", ref: "ISS-3001", qty: -6 }, { date: "2026-10-14", ref: "GRN-0287", qty: 100 }, { date: "2026-10-23", ref: "ISS-3031", qty: -19 }]);
    expect(x.opening).toBe(120);
    expect(x.rows.map((r) => r.balance)).toEqual([220, 201, 195]);
  });

  it("holds exit clearance while assets are out", () => {
    const asset = (tag: string, custodian: string, status: string, custodian_id?: string | null) => ({ id: tag, tag, name: "Laptop", custodian, status, custodian_id });
    const rows = [asset("1", "Ravi Kumar", "In use"), asset("2", "Ravi Kumar", "In store"), asset("3", "Someone else", "Under repair", "r1"), asset("4", "Ravi Kumar", "In use", "other")];
    expect(heldBy(rows, "r1", "ravi kumar").map((a) => a.tag)).toEqual(["1", "3"]);
    expect(clearanceCheck([])).toBe("No assets held");
    expect(clearanceCheck([{ tag: "BG-LT-112", name: "Laptop" }])).toBe("Laptop BG-LT-112 not returned");
  });

  it("says where a bill stands with Finance", () => {
    expect([billState("Pending"), billState("Approved"), billState("Rejected"), billState(undefined)]).toEqual(["Sent to Finance", "Paid", "Rejected by Finance", "Not billed"]);
  });

  it("adds up report rows", () => {
    expect(sumBy([{ c: "B", v: 2 }, { c: "", v: 1 }, { c: "B", v: 3 }], (r) => r.c, [() => 1, (r) => r.v])).toEqual([{ label: "B", values: [2, 5] }, { label: "Not set", values: [1, 1] }]);
  });

  it("offers links only to its own pages", () => {
    const guide = "Stock\n  Stock (/inventory/stock/stock): Items & Stock";
    expect(portalLink("/inventory/stock/stock?tab=items", guide)).toBe(true);
    expect(portalLink("/school/fees", guide)).toBe(false);
    expect(portalLink("https://example.com", guide)).toBe(false);
  });
});

describe("the store's pages and what they send to other portals", () => {
  it("adds GST to orders, receipts and requests", () => {
    expect(withGst([{ qty: 100, price: 245, gst_pct: 18 }, { qty: 2000, price: 9, gst_pct: 18 }])).toBe(50150);
    expect(requestValue(10, 100, 0)).toBe(1000);
  });

  it("books store takings by day and refunds the way they were paid", () => {
    const rows = dailyStoreMoney([{ sold_on: "2026-11-03", amount: 690, paid_by: "UPI" }, { sold_on: "2026-11-03", amount: 100, paid_by: "Online" }, { sold_on: "2026-11-03", amount: 960, paid_by: "Cash" }], [{ code: "SR-0029", returned_on: "2026-11-04", refund: 650, paid_by: "Cash" }, { code: "SR-0030", returned_on: "2026-11-04", refund: 0, paid_by: "UPI" }]);
    expect(rows.map((r) => [r.voucher, r.amount, r.refund])).toEqual([["STORE-20261103-BANK", 790, false], ["STORE-20261103-CASH", 960, false], ["SR-0029", 650, true]]);
  });

  it("tells the parent where their order is", () => {
    expect(parentCollect({ sold_at: "Counter", collected_on: "2026-11-01" })).toBe("");
    expect(parentCollect({ sold_at: "Parent app", collected_on: null, ready_on: null })).toBe("Being packed");
    expect(parentCollect({ sold_at: "Parent app", collected_on: null, ready_on: "2026-11-02" })).toBe("Ready to collect at the school store");
    expect(orderState({ collected_on: "2026-11-03" })).toBe("Collected");
  });

  it("tells uniforms and kits from other stock", () => {
    expect(isUniform("School uniforms")).toBe(true);
    expect(isKit("Textbook set · Classes 1-2", "Books")).toBe(true);
    expect(isKit("A4 paper (75 gsm)", "Stationery")).toBe(false);
    expect([kitType("Notebook set"), kitType("Textbook set"), kitType("Activity kit")]).toEqual(["Notebooks", "Books", "Stationery"]);
    expect([sizeIn("Shirt white 24"), sizeIn("A4 paper (75 gsm)")]).toEqual(["24", ""]);
  });

  it("scores a vendor's price against the other quotes", () => {
    const q = [{ rfq_id: "a", supplier_id: "x", unit_price: 90 }, { rfq_id: "a", supplier_id: "y", unit_price: 110 }, { rfq_id: "b", supplier_id: "x", unit_price: 50 }];
    expect(priceIndex(q, "x")).toBe(90);
    expect(priceIndex(q, "z")).toBeNull();
  });
});

describe("assets, maintenance and contracts", () => {
  it("depreciates in a straight line and stops at 5% of cost", () => {
    expect(depreciationRate("IT equipment")).toBe(33);
    expect(depreciationRate("Furniture")).toBe(10);
    expect(depreciationRate("Something else")).toBe(15);
    expect(depreciated(10000, "2025-01-01", "Furniture", "2026-01-01")).toBe(9001);
    expect(depreciated(10000, "2010-01-01", "IT equipment", "2026-01-01")).toBe(500);
    expect(depreciated(10000, "2026-05-01", "Sports", "2026-01-01")).toBe(10000);
    expect(depreciationRows([{ category: "Furniture", cost: 1000, book_value: 600 }, { category: "Furniture", cost: null, book_value: 100 }])).toEqual([{ category: "Furniture", rate: 10, assets: 2, cost: 1100, depreciation: 400, book: 700 }]);
  });

  it("says where an asset is, and when a job or contract is due", () => {
    expect(place("Staff room", "Vani Varma")).toBe("Staff room · Vani Varma");
    expect([serviceState("2026-11-01", "2026-11-03"), serviceState("2026-11-10", "2026-11-03"), serviceState("2026-12-01", "2026-11-03")]).toEqual(["Overdue", "Due soon", "Scheduled"]);
    const c = (starts_on: string, ends_on: string, renewed = false) => contractState({ starts_on, ends_on, renewed }, "2026-11-03");
    expect([c("2026-04-01", "2027-03-31"), c("2025-12-01", "2026-11-30"), c("2025-01-01", "2025-12-31"), c("2027-01-01", "2027-12-31"), c("2025-01-01", "2025-12-31", true)]).toEqual(["Active", "Expiring", "Expired", "Upcoming", "Renewed"]);
  });

  it("totals repairs, counting only this month's resolutions", () => {
    expect(repairTotals([{ status: "Open", cost: null, done_on: null }, { status: "Resolved", cost: 3800, done_on: "2026-11-02" }, { status: "Resolved", cost: 100, done_on: "2026-10-02" }], "2026-11-03")).toEqual({ open: 1, progress: 0, resolved: 1, cost: 3900 });
  });
});
