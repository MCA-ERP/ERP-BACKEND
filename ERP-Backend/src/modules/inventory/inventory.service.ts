import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import * as iv from "../school/inv.service";
import * as iv2 from "../school/inv2.service";
import * as lb2 from "../school/lib2.service";
import { directory } from "../school/hr.service";
import { clearDept } from "../school/hr4.service";
import { alertTitle, openAlerts } from "../school/gate-shared";
import { assetRows, billToFinance, depreciationRate, heldBy, itemExtras, need130, need131, purchaseLimit, ready130, ready131, withGst } from "../school/inv-shared";
import { requestValue } from "../school/store-money";
import { parentOrders } from "./store.service";
import { assets, contracts, upkeep } from "./assets.service";
export { assets, upkeep };
import { maintenance as vehicleMaintenance } from "../school/tr2.service";
import { raiseTicket, whoAmI } from "../teacher/teacher.service";

/**
 * The Inventory & Assets portal. Items, stock, suppliers, orders, receipts, assets and maintenance are the School Admin
 * inventory module's own records, changed through the same services, so both portals always show the same thing.
 */
const uid = z.string().uuid("Invalid id.");
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-01.");
export const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const addDays = (d: string, n: number) => new Date(Date.parse(d + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
const nice = (d: string) => new Date(d.slice(0, 10) + "T00:00:00Z").toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const money = (n: number) => `₹${n.toLocaleString("en-IN")}`;
const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const one = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? v[0] ?? null : v ?? null);
const BASE = "/inventory";
export const HREF = {
  dashboard: `${BASE}/dashboard/store-dashboard`, stock: `${BASE}/stock/stock`, store: `${BASE}/school-store/school-store`,
  suppliers: `${BASE}/suppliers/suppliers`, purchases: `${BASE}/purchases/purchases`, receipt: `${BASE}/goods-receipt/goods-receipt`,
  assets: `${BASE}/assets/assets`, allocation: `${BASE}/allocation/asset-allocation`, maintenance: `${BASE}/maintenance/maintenance`,
};
/** Every row of a query, a thousand at a time. */
async function paged<T>(query: (from: number, to: number) => PromiseLike<{ data: unknown; error: { code?: string; message: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) { const r = check((await query(from, from + 999)) as { data: T[] | null; error: { code?: string; message: string } | null }) ?? []; out.push(...r); if (r.length < 1000) return out; }
}

// ═════════════ items and stock ═════════════
export const stockState = (i: { in_stock: number; reorder_at: number }) => (i.in_stock <= 0 ? "Out of stock" : i.in_stock <= i.reorder_at ? "Low stock" : "In stock");
async function itemRows(inst: string) {
  const [base, E, sup] = await Promise.all([
    lb2.items(inst), itemExtras(inst),
    supabaseAdmin.from("inv_suppliers").select("id, name, status").eq("institution_id", inst).order("name"),
  ]);
  const suppliers = check(sup) as { id: string; name: string; status: string }[];
  const S = new Map(suppliers.map((x) => [x.id, x.name]));
  return {
    categories: base.categories, suppliers,
    items: base.items.map((x) => { const e = E.get(x.id); return { ...x, category: x.category === "—" ? "" : x.category, location: e?.location ?? "Main store", supplier: e?.supplier_id ? S.get(e.supplier_id) ?? "" : "", size: e?.size ?? "", gst_pct: e?.gst_pct ?? 0, status: stockState(x) }; }),
  };
}
export function stockTotals(items: { in_stock: number; reorder_at: number; unit_price: number; category: string }[]) {
  return {
    items: items.length, categories: new Set(items.map((x) => x.category).filter(Boolean)).size, value: items.reduce((n, x) => n + x.in_stock * x.unit_price, 0),
    low: items.filter((x) => stockState(x) === "Low stock").length, out: items.filter((x) => stockState(x) === "Out of stock").length,
  };
}
export async function stock(inst: string) {
  const [r, dir] = await Promise.all([itemRows(inst), directory(inst)]);
  return {
    totals: stockTotals(r.items), items: r.items, categories: r.categories, suppliers: r.suppliers.filter((s) => s.status === "Active").map((s) => ({ id: s.id, name: s.name })),
    staff: dir.items.filter((s) => s.status === "Active").map((s) => ({ id: s.id, name: s.name, department: s.department })).sort((a, b) => a.name.localeCompare(b.name)),
    departments: [...new Set(dir.items.map((s) => s.department).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
  };
}

export interface Move { id: string; ref: string; date: string; item_id: string; type: "Received" | "Issued" | "Sold" | "Returned" | "Adjusted"; qty: number; party: string; person: string }
/** Every change to stock, newest first: goods received, items issued, store sales and approved corrections. */
async function moves(inst: string, itemId?: string): Promise<Move[]> {
  type G = { grn_id: string; item_id: string; qty: number; g: { code: string; received_on: string; s: { name: string } | { name: string }[] | null } | { code: string; received_on: string; s: { name: string } | { name: string }[] | null }[] };
  type B = { bill_id: string; item_id: string; qty: number; b: { code: string; sold_on: string; sold_at: string } | { code: string; sold_on: string; sold_at: string }[] };
  type I = { id: string; code: string; item_id: string; qty: number; issued_to: string; person: string; issued_on: string };
  type A = { id: string; code: string; item_id: string; change: number; reason: string; kind: string; by_name: string; adj_on: string };
  type R = { id: string; code: string; item_id: string; new_item_id: string | null; qty: number; returned_on: string };
  // goods taken back at the school store come in; what is given in exchange goes out
  const returns = (await ready131()) ? await paged<R>((from, to) => {
    const q = supabaseAdmin.from("store_returns").select("id, code, item_id, new_item_id, qty, returned_on").eq("institution_id", inst);
    return (itemId ? q.or(`item_id.eq.${z.string().uuid().parse(itemId)},new_item_id.eq.${itemId}`) : q).order("id").range(from, to);
  }) : [];
  const [grn, iss, sold, adj] = await Promise.all([
    paged<G>((from, to) => {
      const q = supabaseAdmin.from("inv_grn_lines").select("grn_id, item_id, qty, g:grn_id!inner(institution_id, code, received_on, s:supplier_id(name))").eq("g.institution_id", inst);
      return (itemId ? q.eq("item_id", itemId) : q).order("grn_id").order("item_id").range(from, to);
    }),
    paged<I>((from, to) => {
      const q = supabaseAdmin.from("inv_issues").select("id, code, item_id, qty, issued_to, person, issued_on").eq("institution_id", inst);
      return (itemId ? q.eq("item_id", itemId) : q).order("id").range(from, to);
    }),
    paged<B>((from, to) => {
      const q = supabaseAdmin.from("store_bill_lines").select("bill_id, item_id, qty, b:bill_id!inner(institution_id, code, sold_on, sold_at)").eq("b.institution_id", inst);
      return (itemId ? q.eq("item_id", itemId) : q).order("bill_id").order("item_id").range(from, to);
    }),
    paged<A>((from, to) => {
      const q = supabaseAdmin.from("inv_adjustments").select("id, code, item_id, change, reason, kind, by_name, adj_on").eq("institution_id", inst).eq("status", "Approved");
      return (itemId ? q.eq("item_id", itemId) : q).order("id").range(from, to);
    }),
  ]);
  const swapped = returns.flatMap((x): Move[] => [
    { id: `r${x.id}`, ref: x.code, date: x.returned_on, item_id: x.item_id, type: "Returned", qty: x.qty, party: "School store", person: "" },
    ...(x.new_item_id ? [{ id: `x${x.id}`, ref: x.code, date: x.returned_on, item_id: x.new_item_id, type: "Sold" as const, qty: -x.qty, party: "School store", person: "Exchange" }] : []),
  ]).filter((x) => !itemId || x.item_id === itemId);
  const out: Move[] = [
    ...swapped,
    ...grn.filter((x) => x.qty > 0).map((x): Move => { const g = one(x.g)!; return { id: `g${x.grn_id}${x.item_id}`, ref: g.code, date: g.received_on, item_id: x.item_id, type: "Received", qty: x.qty, party: "Store", person: one(g.s)?.name ?? "" }; }),
    ...iss.map((x): Move => ({ id: x.id, ref: x.code, date: x.issued_on, item_id: x.item_id, type: "Issued", qty: -x.qty, party: x.issued_to, person: x.person })),
    ...sold.map((x): Move => { const b = one(x.b)!; return { id: `s${x.bill_id}${x.item_id}`, ref: b.code, date: b.sold_on, item_id: x.item_id, type: "Sold", qty: -x.qty, party: "School store", person: b.sold_at }; }),
    ...adj.map((x): Move => ({ id: x.id, ref: x.code, date: x.adj_on, item_id: x.item_id, type: "Adjusted", qty: x.change, party: x.reason || x.kind, person: x.by_name })),
  ];
  return out.sort((a, b) => b.date.localeCompare(a.date) || b.ref.localeCompare(a.ref, undefined, { numeric: true }));
}
export async function movements(inst: string) {
  const [m, i] = await Promise.all([moves(inst), lb2.items(inst)]);
  const N = new Map(i.items.map((x) => [x.id, x.name]));
  return { items: m.slice(0, 1000).map((x) => ({ ...x, item: N.get(x.item_id) ?? "" })) };
}
/** The stock card: the opening figure worked back from what is on the shelf now, then each change with the balance. */
export function ledger<M extends { date: string; ref: string; qty: number }>(onHand: number, changes: M[]) {
  const inOrder = [...changes].sort((a, b) => a.date.localeCompare(b.date) || a.ref.localeCompare(b.ref, undefined, { numeric: true }));
  let balance = onHand - inOrder.reduce((n, x) => n + x.qty, 0);
  const opening = balance;
  return { opening, rows: inOrder.map((x) => ({ ...x, balance: (balance += x.qty) })) };
}
export async function stockCard(inst: string, id: string) {
  const item = (await itemRows(inst)).items.find((x) => x.id === id);
  if (!item) throw new HttpError(404, "Item not found.");
  return { item: { code: item.code, name: item.name, location: item.location, supplier: item.supplier }, ...ledger(item.in_stock, await moves(inst, id)) };
}
export async function issue(inst: string, input: unknown) {
  const i = z.object({ item_id: uid, qty: z.number().int().min(1, "Enter the quantity.").max(1_000_000), department: z.string().trim().min(1, "Choose the department.").max(80), requested_by: z.string().trim().max(120).default(""), purpose: z.string().trim().max(160).default("") }).strict().parse(input);
  return iv.issueStock(inst, { item_id: i.item_id, qty: i.qty, to_kind: "Department", issued_to: i.department, person: i.requested_by, purpose: i.purpose });
}
export async function addItem(inst: string, input: unknown) {
  const i = z.object({
    name: z.string().trim().min(2, "Enter the item.").max(160), category_id: uid.nullable().optional(), new_category: z.string().trim().max(80).optional(), unit: z.string().trim().max(20).default("pieces"),
    in_stock: z.number().int().min(0).max(10_000_000), reorder_at: z.number().int().min(0).max(10_000_000), unit_price: z.number().int().min(0).max(10_000_000), location: z.string().trim().max(60).default(""), supplier_id: uid.nullable().optional(), size: z.string().trim().max(10).default(""), gst_pct: z.number().int().min(0).max(40).default(0),
  }).strict().parse(input);
  if (i.size || i.gst_pct) await need131();
  if (i.supplier_id && !check(await supabaseAdmin.from("inv_suppliers").select("id").eq("id", i.supplier_id).eq("institution_id", inst).maybeSingle())) throw new HttpError(404, "Supplier not found.");
  if (i.location || i.supplier_id) await need130();
  // the same name may be listed once for each size
  const same = check(await supabaseAdmin.from("inv_items").select(`id${(await ready131()) ? ", size" : ""}`).eq("institution_id", inst).ilike("name", i.name.replace(/[%_\\]/g, "\\$&")).limit(200)) as unknown as { size?: string }[];
  if (same.some((x) => (x.size ?? "").toLowerCase() === i.size.toLowerCase())) throw new HttpError(409, i.size ? "That item is already listed in this size." : "That item is already in the list.");
  const category_id = i.new_category ? ((await lb2.addItemCategory(inst, { name: i.new_category })) as unknown as { id: string }).id : i.category_id ?? null;
  const made = (await lb2.addItem(inst, { name: i.name, category_id, unit: i.unit, in_stock: i.in_stock, reorder_at: i.reorder_at, unit_price: i.unit_price })) as unknown as { id: string; code: string };
  if (await ready130()) check(await supabaseAdmin.from("inv_items").update({ location: i.location || "Main store", supplier_id: i.supplier_id ?? null, ...((await ready131()) ? { size: i.size, gst_pct: i.gst_pct } : {}) }).eq("id", made.id).eq("institution_id", inst).select("id"));
  return made;
}
export async function requestStock(inst: string, me: string, input: unknown) {
  const { reason, ...i } = z.object({ item_id: uid, qty: z.number().int().min(1, "Enter the quantity.").max(1_000_000), reason: z.string().trim().max(160).optional() }).strict().parse(input);
  if (reason) await need131();
  const who = await whoAmI(inst, me);
  const made = (await iv.addRequest(inst, { ...i, department: "Store", requested_by: who.name })) as unknown as { id: string; code: string };
  if (reason) check(await supabaseAdmin.from("inv_requests").update({ reason }).eq("id", made.id).eq("institution_id", inst).select("id"));
  return made;
}

// ═════════════ purchases: requests, orders, quotations ═════════════
export async function requests(inst: string) {
  const more = await ready131();
  const [r, limit, it, links] = await Promise.all([
    iv.requests(inst), purchaseLimit(inst), itemRows(inst),
    more ? supabaseAdmin.from("inv_requests").select("id, item_id, reason, p:po_id(code)").eq("institution_id", inst).limit(5000) : Promise.resolve({ data: [], error: null }),
  ]);
  const I = new Map(it.items.map((x) => [x.id, x]));
  const L = new Map((check(links) as unknown as { id: string; reason: string; p: { code: string } | { code: string }[] | null }[]).map((x) => [x.id, x]));
  return {
    limit,
    items: r.items.map((x) => { const i = I.get(x.item_id); const value = requestValue(x.qty, i?.unit_price ?? 0, i?.gst_pct ?? 0); const l = L.get(x.id); return { ...x, value, reason: l?.reason ?? "", po: one(l?.p)?.code ?? "", needs_principal: x.status === "Pending approval" && value > limit }; }),
  };
}
/** The store decides requests up to the school's limit; bigger ones are the Principal's. */
export async function decideRequest(inst: string, id: string, input: unknown) {
  const x = (await requests(inst)).items.find((r) => r.id === id);
  if (!x) throw new HttpError(404, "Request not found.");
  if (x.needs_principal) throw new HttpError(403, "A request this large needs the Principal's decision.");
  return iv.decideRequest(inst, id, input);
}
export async function orders(inst: string) {
  const [o, limit] = await Promise.all([iv.orders(inst), purchaseLimit(inst)]);
  return { ...o, limit, items: o.items.map((x) => ({ ...x, needs_principal: x.status === "Pending approval" && x.amount > limit })) };
}
/** An order within the limit (or within a request the Principal approved) goes out at once; a bigger one waits. */
async function dispatch(inst: string, poId: string, approvedUpTo = 0) {
  const o = await orders(inst);
  const po = o.items.find((x) => x.id === poId);
  if (!po) throw new HttpError(404, "Order not found.");
  if (po.amount > Math.max(o.limit, approvedUpTo)) return { code: po.code, status: "Pending approval", amount: po.amount, limit: o.limit };
  await iv.decideOrder(inst, poId, { action: "approve" });
  return { code: po.code, status: "Sent", amount: po.amount, limit: o.limit };
}
/** What the Principal approved on a request, when this order is for that item and nothing else. */
async function principalApproved(inst: string, requestId: string, lines: unknown) {
  const ok = check(await supabaseAdmin.from("principal_decisions").select("id").eq("institution_id", inst).eq("kind", "purchase").eq("ref_id", `req:${requestId}`).eq("action", "approve").limit(1)) as unknown[];
  if (!ok.length) return 0;
  const r = (await requests(inst)).items.find((x) => x.id === requestId);
  const l = z.array(z.object({ item_id: z.string(), qty: z.number() }).passthrough()).safeParse(lines);
  return r && l.success && l.data.length === 1 && l.data[0]!.item_id === r.item_id && l.data[0]!.qty <= r.qty ? r.value : 0;
}
export async function createOrder(inst: string, input: unknown) {
  const { request_id, ...rest } = z.object({ request_id: uid.optional(), supplier_id: z.unknown(), delivery_by: z.unknown().optional(), lines: z.unknown() }).strict().parse(input);
  if (request_id && !check(await supabaseAdmin.from("inv_requests").select("id").eq("id", request_id).eq("institution_id", inst).eq("status", "Approved").maybeSingle())) throw new HttpError(409, "That request is not approved, or is already ordered.");
  const upTo = request_id ? await principalApproved(inst, request_id, rest.lines) : 0;
  const po = (await iv.createOrder(inst, rest)) as { id: string; code: string };
  if (request_id) check(await supabaseAdmin.from("inv_requests").update({ status: "Ordered", ...((await ready131()) ? { po_id: po.id } : {}) }).eq("id", request_id).eq("institution_id", inst).eq("status", "Approved").select("id"));
  return dispatch(inst, po.id, upTo);
}
export async function sendOrder(inst: string, id: string) {
  const r = await dispatch(inst, id);
  if (r.status !== "Sent") throw new HttpError(403, `Orders above ${money(r.limit)} need the Principal's approval.`);
  return r;
}
export async function award(inst: string, rfqId: string, input: unknown) {
  const made = await iv2.award(inst, rfqId, input);
  const po = check(await supabaseAdmin.from("inv_pos").select("id").eq("institution_id", inst).eq("code", made.po).maybeSingle()) as { id: string } | null;
  if (!po) throw new HttpError(500, "The order was not created.");
  const r = await dispatch(inst, po.id);
  return { po: made.po, status: r.status };
}

// ═════════════ invoice matching ═════════════
export async function matching(inst: string) {
  const [b, o, s, g] = await Promise.all([iv2.bills(inst), iv.orders(inst), iv.suppliers(inst), (async () => { if (!(await ready131())) return [] as { po_id: string | null; invoice_no: string }[]; return check(await supabaseAdmin.from("inv_grns").select("po_id, invoice_no").eq("institution_id", inst).neq("invoice_no", "").limit(5000)) as { po_id: string | null; invoice_no: string }[]; })()]);
  const invoices = g;
  const taken = new Set(b.items.map((x) => x.bill_no.toLowerCase()));
  return {
    ...b,
    items: b.items.map((x) => ({ ...x, contact: s.items.find((v) => v.name === x.vendor)?.contact ?? "" })),
    orders: b.orders.map((x) => ({ ...x, invoice: invoices.find((v) => v.po_id === x.id && !taken.has(v.invoice_no.toLowerCase()))?.invoice_no ?? "", received: withGst(o.items.find((y) => y.id === x.id)?.lines.map((l) => ({ qty: l.received, price: l.price, gst_pct: l.gst_pct })) ?? []) })),
  };
}
/** Hold stops Fee & Finance paying the order's bills; sending (or paying the received value) releases them. */
export async function decideMatch(inst: string, me: string, id: string, input: unknown) {
  const { action } = z.object({ action: z.enum(["send", "hold", "pay_received"]) }).strict().parse(input);
  const bill = (await iv2.bills(inst)).items.find((x) => x.id === id);
  if (!bill) throw new HttpError(404, "Not found.");
  await iv2.decideBill(inst, id, { action });
  if (action !== "hold") for (const r of (await receipts(inst)).items.filter((x) => x.po_id === bill.po_id && x.bill === "Not billed" && x.total > 0)) await billToFinance(inst, r, r.supplier, r.total, me);
  return { ok: true };
}

// ═════════════ goods receipt ═════════════
export const billState = (s: string | undefined) => (s === "Approved" ? "Paid" : s === "Rejected" ? "Rejected by Finance" : s === "Pending" ? "Sent to Finance" : "Not billed");
export async function receipts(inst: string) {
  const more = await ready130();
  const [r, links] = await Promise.all([
    iv.receipts(inst),
    more ? supabaseAdmin.from("inv_grns").select("id, e:expense_id(status)").eq("institution_id", inst).not("expense_id", "is", null).limit(5000) : Promise.resolve({ data: [], error: null }),
  ]);
  const L = new Map((check(links) as unknown as { id: string; e: { status: string } | { status: string }[] | null }[]).map((x) => [x.id, one(x.e)?.status]));
  // before migration 130 the bill is found by its voucher number, which is the receipt number
  const byCode = more ? new Map<string, string>() : new Map((check(await supabaseAdmin.from("fee_expenses").select("voucher, status").eq("institution_id", inst).like("voucher", "GRN-%").limit(5000)) as { voucher: string; status: string }[]).map((x) => [x.voucher, x.status]));
  return { ...r, items: r.items.map((x) => ({ ...x, bill: billState(L.get(x.id) ?? byCode.get(x.code)) })) };
}
export const receive = (inst: string, me: string, input: unknown) => iv.receive(inst, input, me);
/** Sends a receipt's bill again, for one that could not be raised (or came before this portal). */
export async function sendBill(inst: string, me: string, id: string) {
  await need130();
  const g = check(await supabaseAdmin.from("inv_grns").select("id, code, supplier_id, expense_id").eq("id", id).eq("institution_id", inst).maybeSingle()) as { id: string; code: string; supplier_id: string | null; expense_id: string | null } | null;
  if (!g) throw new HttpError(404, "Receipt not found.");
  if (g.expense_id || (check(await supabaseAdmin.from("fee_expenses").select("id").eq("institution_id", inst).eq("voucher", g.code)) as unknown[]).length) throw new HttpError(409, "Finance already has this bill.");
  const r = (await iv.receipts(inst)).items.find((x) => x.id === id);
  if (!r || r.total <= 0) throw new HttpError(409, "There is nothing to bill on this receipt.");
  await billToFinance(inst, g, r.supplier, r.total, me);
  return { ok: true };
}

// ═════════════ suppliers ═════════════
export async function suppliers(inst: string) {
  const more = await ready131();
  const [s, v, o, extra] = await Promise.all([
    iv.suppliers(inst), iv2.vendors(inst), iv.orders(inst),
    more ? supabaseAdmin.from("inv_suppliers").select("id, code, contact_person, payment_terms").eq("institution_id", inst).limit(5000) : Promise.resolve({ data: [], error: null }),
  ]);
  const V = new Map(v.items.map((x) => [x.id, x]));
  const E = new Map((check(extra) as { id: string; code: string; contact_person: string; payment_terms: string }[]).map((x) => [x.id, x]));
  // bank numbers are entered here but not read back in full
  return {
    items: s.items.map((x) => { const y = V.get(x.id); const e = E.get(x.id); const mine = o.items.filter((p) => p.supplier_id === x.id); return { ...x, code: e?.code ?? "", contact_person: e?.contact_person ?? "", payment_terms: e?.payment_terms ?? "", orders: mine.length, order_list: mine.map((p) => ({ id: p.id, code: p.code, raised_on: p.raised_on, summary: p.summary, amount: p.amount, status: p.status })), pan: y?.pan ?? "", account_last4: (y?.bank_account ?? "").slice(-4), bank_details: !!y?.bank_details, ifsc: y?.ifsc ?? "", msme: y?.msme ?? "", rating: y?.rating === null || y?.rating === undefined ? null : Number(y.rating), gst_ok: !!y?.gst_ok, pan_ok: !!y?.pan_ok, bank_status: y?.bank_status ?? "Pending", vendor_status: y?.vendor_status ?? "Pending checks" }; }).sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }) || a.name.localeCompare(b.name)),
  };
}
export interface Scored { id: string; name: string; on_time: number | null; rejected: number | null; price_index: number | null; rating: number | null; status: string }
/** 100 is the going rate: each quote against the average of the quotes for the same request. */
export function priceIndex(quotes: { rfq_id: string; supplier_id: string; unit_price: number }[], supplier: string) {
  const ratios = quotes.filter((q) => q.supplier_id === supplier).flatMap((q) => { const all = quotes.filter((x) => x.rfq_id === q.rfq_id); return all.length > 1 ? [q.unit_price / (all.reduce((n, x) => n + x.unit_price, 0) / all.length)] : []; });
  return ratios.length ? Math.round((ratios.reduce((n, x) => n + x, 0) / ratios.length) * 100) : null;
}
export async function scorecards(inst: string) {
  const since = addDays(today(), -365); const more = await ready131();
  const [s, p, g, l, q] = await Promise.all([
    suppliers(inst),
    supabaseAdmin.from("inv_pos").select("id, supplier_id, delivery_by").eq("institution_id", inst).gte("raised_on", since).in("status", ["Sent", "Partly received", "Received"]).limit(5000),
    supabaseAdmin.from("inv_grns").select("id, po_id, supplier_id, received_on").eq("institution_id", inst).gte("received_on", since).limit(5000),
    more ? paged<{ grn_id: string; qty: number; rejected: number }>((a, b) => supabaseAdmin.from("inv_grn_lines").select("grn_id, qty, rejected, g:grn_id!inner(institution_id, received_on)").eq("g.institution_id", inst).gte("g.received_on", since).order("grn_id").order("item_id").range(a, b)) : Promise.resolve([]),
    supabaseAdmin.from("inv_quotes").select("rfq_id, supplier_id, unit_price, r:rfq_id!inner(institution_id)").eq("r.institution_id", inst).limit(5000),
  ]);
  const P = check(p) as { id: string; supplier_id: string; delivery_by: string | null }[]; const G = check(g) as { id: string; po_id: string | null; supplier_id: string | null; received_on: string }[]; const Q = check(q) as unknown as { rfq_id: string; supplier_id: string; unit_price: number }[];
  const items: Scored[] = s.items.filter((x) => x.vendor_status !== "Rejected").map((x) => {
    const done = P.filter((po) => po.supplier_id === x.id && po.delivery_by && G.some((r) => r.po_id === po.id));
    const onTime = done.filter((po) => G.filter((r) => r.po_id === po.id).every((r) => r.received_on <= po.delivery_by!)).length;
    const mine = new Set(G.filter((r) => r.supplier_id === x.id).map((r) => r.id)); const lines = l.filter((y) => mine.has(y.grn_id));
    const got = lines.reduce((n, y) => n + y.qty + y.rejected, 0);
    const pct = done.length ? Math.round((onTime / done.length) * 100) : null;
    return { id: x.id, name: x.name, on_time: pct, rejected: got ? Math.round((lines.reduce((n, y) => n + y.rejected, 0) / got) * 1000) / 10 : null, price_index: priceIndex(Q, x.id), rating: x.rating, status: x.vendor_status === "Blacklisted" ? "Blacklisted" : x.vendor_status !== "Verified" ? "Pending checks" : pct !== null && pct < 85 ? "At risk" : "Approved" };
  });
  return { items };
}

// ═════════════ reports ═════════════
export function sumBy<T>(rows: T[], key: (r: T) => string, values: ((r: T) => number)[]) {
  const m = new Map<string, number[]>();
  for (const r of rows) { const k = key(r) || "Not set"; const v = m.get(k) ?? values.map(() => 0); values.forEach((f, i) => { v[i] = v[i]! + f(r); }); m.set(k, v); }
  return [...m.entries()].map(([label, v]) => ({ label, values: v })).sort((a, b) => a.label.localeCompare(b.label));
}
/** Category by category: what depreciation has taken off what the assets cost. */
export function depreciationRows(list: { category: string; cost: number | null; book_value: number }[]) {
  // an asset with no recorded cost shows no depreciation: its value is the cost
  return sumBy(list, (x) => x.category, [() => 1, (x) => x.cost ?? x.book_value, (x) => x.book_value])
    .map((r) => ({ category: r.label, rate: depreciationRate(r.label), assets: r.values[0]!, cost: r.values[1]!, depreciation: Math.max(0, r.values[1]! - r.values[2]!), book: r.values[2]! }));
}
export async function reports(inst: string) {
  const since = addDays(today(), -30);
  const [it, iss, a] = await Promise.all([
    itemRows(inst),
    paged<{ qty: number; item_id: string }>((p, q) => supabaseAdmin.from("inv_issues").select("qty, item_id").eq("institution_id", inst).gte("issued_on", since).order("id").range(p, q)),
    assets(inst),
  ]);
  const used = new Map<string, number>(); for (const x of iss) used.set(x.item_id, (used.get(x.item_id) ?? 0) + x.qty);
  return {
    stock: sumBy(it.items, (x) => x.category, [() => 1, (x) => x.in_stock * x.unit_price, (x) => (used.get(x.id) ?? 0) * x.unit_price, (x) => (x.status === "In stock" ? 0 : 1)]).map((r) => ({ category: r.label, items: r.values[0]!, value: r.values[1]!, used: r.values[2]!, low: r.values[3]! })),
    depreciation: depreciationRows(a.items),
  };
}

// ═════════════ dashboard ═════════════
export async function dashboard(inst: string) {
  const [it, ord, a, up] = await Promise.all([
    itemRows(inst),
    ready131().then(async (m) => check(await supabaseAdmin.from("inv_po_lines").select(`qty, price, received${m ? ", gst_pct" : ""}, po:po_id!inner(institution_id, status, id)`).eq("po.institution_id", inst).in("po.status", ["Sent", "Partly received"]).limit(10000))),
    iv.assets(inst), upkeep(inst),
  ]);
  const open = up.repairs.filter((r) => r.status !== "Resolved");
  const L = ord as unknown as { qty: number; price: number; received: number; gst_pct?: number; po: { id: string } | { id: string }[] }[];
  const t = stockTotals(it.items);
  const due = up.services.filter((s) => s.status !== "Scheduled");
  return {
    date: today(),
    stock: { low: t.low + t.out, items: t.items },
    orders: { count: new Set(L.map((x) => one(x.po)!.id)).size, value: withGst(L.map((x) => ({ qty: Math.max(0, x.qty - x.received), price: x.price, gst_pct: x.gst_pct }))) },
    assets: { count: a.items.length, value: a.items.reduce((n, x) => n + x.book_value, 0) },
    maintenance: { due: due.length, repairs: open.length },
    low: it.items.filter((x) => x.status !== "In stock").sort((x, y) => Number(y.in_stock <= 0) - Number(x.in_stock <= 0)).slice(0, 8).map((x) => ({ id: x.id, name: x.name, in_stock: x.in_stock, reorder_at: x.reorder_at, status: x.status })),
    services: due.slice(0, 5), repairs: open.slice(0, 5),
    by_category: sumBy(a.items, (x) => x.category, [(x) => x.book_value]).map((x) => ({ category: x.label, value: x.values[0]! })).slice(0, 10),
  };
}

// ═════════════ notifications and the bell ═════════════
export interface Note { key: string; tone: "bad" | "warn" | "info"; mark: string; title: string; note: string; when: string; href: string; read: boolean }
export async function notifications(inst: string, profile: string): Promise<{ items: Note[]; unread: number }> {
  const now = today(); const week = new Date(Date.now() - 7 * 86400000).toISOString();
  const [it, ord, req, shop, up, exits, decided, tickets, reads, alerts] = await Promise.all([
    itemRows(inst), iv.orders(inst),
    supabaseAdmin.from("inv_requests").select("id, code, qty, department, item:item_id(name)").eq("institution_id", inst).eq("status", "Pending approval").limit(20),
    parentOrders(inst), upkeep(inst), clearance(inst),
    supabaseAdmin.from("principal_decisions").select("id, title, action, decided_at, decided_name").eq("institution_id", inst).eq("kind", "purchase").gte("decided_at", week).order("decided_at", { ascending: false }).limit(10),
    supabaseAdmin.from("hd_tickets").select("id, code, subject").eq("institution_id", inst).eq("created_by", profile).eq("status", "Waiting on you").limit(20),
    supabaseAdmin.from("staff_notification_reads").select("key").eq("profile_id", profile).limit(5000),
    openAlerts(inst),
  ]);
  const R = new Set(((check(reads) ?? []) as { key: string }[]).map((x) => x.key));
  const items: Note[] = [];
  const add = (n: Omit<Note, "read">) => items.push({ ...n, key: n.key.slice(0, 120), read: R.has(n.key.slice(0, 120)) });
  for (const a of alerts) add({ key: `alert:${a.id}`, tone: "bad", mark: "!", title: alertTitle(a), note: a.message, when: "Today", href: `${HREF.dashboard}?tab=notifications` });
  const low = it.items.filter((x) => x.status !== "In stock");
  if (low.length) add({ key: `inv-low:${now}:${low.length}`, tone: "bad", mark: "!", title: `${plural(low.length, "item")} low or out of stock`, note: "Raise purchase requests", when: "Today", href: `${HREF.stock}?tab=items` });
  for (const [state, verb] of [["Packing", "to pack"], ["Ready to collect", "ready to collect"]] as const) {
    const list = shop.items.filter((x) => x.status === state);
    if (list.length) add({ key: `inv-${state === "Packing" ? "pack" : "collect"}:${list.map((x) => x.code).join(",")}`, tone: "info", mark: "O", title: `${plural(list.length, "parent order")} ${verb}`, note: list.slice(0, 3).map((x) => [x.student, x.class_label && `(${x.class_label})`].filter(Boolean).join(" ")).join(", "), when: "Today", href: `${HREF.store}?tab=orders` });
  }
  for (const o of ord.items.filter((x) => ["Sent", "Partly received"].includes(x.status) && x.delivery_by && x.delivery_by <= now).slice(0, 10)) add({ key: `inv-due:${o.id}:${o.delivery_by}`, tone: "warn", mark: "G", title: `${o.code} is ${o.delivery_by! < now ? "late" : "due today"}`, note: `${o.supplier} · ${money(o.amount)}`, when: `Delivery by ${nice(o.delivery_by!)}`, href: `${HREF.receipt}?tab=waiting` });
  for (const d of (check(decided) ?? []) as { id: string; title: string; action: string; decided_at: string; decided_name: string }[]) add({ key: `inv-principal:${d.id}`, tone: d.action === "approve" ? "info" : "warn", mark: "P", title: `Purchase ${d.action === "approve" ? "approved" : "rejected"} by the Principal`, note: d.title, when: nice(d.decided_at), href: `${HREF.purchases}?tab=orders` });
  for (const r of (check(req) ?? []) as unknown as { id: string; code: string; qty: number; department: string; item: { name: string } | { name: string }[] | null }[]) add({ key: `inv-request:${r.id}`, tone: "info", mark: "R", title: `${r.code} waits for a decision`, note: `${one(r.item)?.name ?? "Item"} × ${r.qty}${r.department ? ` · ${r.department}` : ""}`, when: "", href: `${HREF.purchases}?tab=requests` });
  for (const s of up.services.filter((x) => x.status !== "Scheduled").slice(0, 10)) add({ key: `inv-service:${s.id}:${s.due}`, tone: "warn", mark: "M", title: `${s.job} ${s.status === "Overdue" ? "overdue" : `due ${nice(s.due)}`}`, note: s.asset, when: "", href: `${HREF.maintenance}?tab=schedule` });
  const amc = await contracts(inst);
  for (const c of amc.items.filter((x) => x.status === "Expiring" || x.status === "Expired").slice(0, 10)) add({ key: `inv-amc:${c.id}:${c.status}`, tone: "warn", mark: "A", title: `${c.code} ${c.status === "Expired" ? "has expired" : "is ending soon"}`, note: `${c.vendor} · ${c.covers}`, when: `Ends ${nice(c.ends_on)}`, href: `${HREF.maintenance}?tab=contracts` });
  for (const r of up.repairs.filter((x) => x.source === "Help desk").slice(0, 10)) add({ key: `inv-repair:${r.id}`, tone: "info", mark: "R", title: `Repair request: ${r.asset}`, note: r.location, when: nice(r.due), href: `${HREF.maintenance}?tab=repairs` });
  for (const x of exits.items.filter((e) => e.state === "Pending")) add({ key: `exit:${x.id}`, tone: "info", mark: "E", title: `${x.name} is leaving · store clearance pending`, note: x.check, when: `Last day ${nice(x.last_day)}`, href: `${HREF.dashboard}?tab=staff-exit-clearance` });
  for (const t of (check(tickets) ?? []) as { id: string; code: string; subject: string }[]) add({ key: `hd:${t.id}`, tone: "warn", mark: "?", title: `${t.code} is waiting on you`, note: t.subject, when: "", href: `${BASE}/dashboard/help-desk?tab=my-requests` });
  return { items, unread: items.filter((n) => !n.read).length };
}
export async function markRead(inst: string, profile: string, input: unknown) {
  const { keys } = z.object({ keys: z.array(z.string().max(120)).max(200).optional() }).strict().parse(input ?? {});
  const list = keys?.length ? keys : (await notifications(inst, profile)).items.map((n) => n.key);
  if (list.length) check(await supabaseAdmin.from("staff_notification_reads").upsert(list.map((key) => ({ profile_id: profile, key })), { onConflict: "profile_id,key" }).select("key"));
  return { ok: true };
}
export async function me(inst: string, profile: string) {
  const [who, n, i] = await Promise.all([
    supabaseAdmin.from("user_profiles").select("designation").eq("id", profile).eq("institution_id", inst).maybeSingle(),
    notifications(inst, profile),
    paged<{ in_stock: number; reorder_at: number }>((a, b) => supabaseAdmin.from("inv_items").select("in_stock, reorder_at").eq("institution_id", inst).order("id").range(a, b)),
  ]);
  return { line: (check(who) as { designation: string | null } | null)?.designation || "Store & Assets In-charge", badges: { low: i.filter((x) => stockState(x) !== "In stock").length, unread: n.unread } };
}

// ═════════════ top bar search: item, asset tag, serial or order number ═════════════
export async function search(inst: string, raw: unknown) {
  const q = String(raw ?? "").trim().toLowerCase().slice(0, 60);
  if (q.length < 2) return { hits: [] };
  const [i, a, o] = await Promise.all([lb2.items(inst), assets(inst), iv.orders(inst)]);
  const find = (href: string, tab: string, text: string) => `${href}?tab=${tab}&q=${encodeURIComponent(text)}`;
  return {
    hits: [
      ...i.items.filter((x) => `${x.code} ${x.name}`.toLowerCase().includes(q)).slice(0, 8).map((x) => ({ type: "item" as const, id: x.id, title: x.name, subtitle: `${x.code} · ${x.in_stock} ${x.unit} on hand`, href: find(HREF.stock, "items", x.code) })),
      ...a.items.filter((x) => `${x.tag} ${x.name} ${x.serial_no}`.toLowerCase().includes(q)).slice(0, 8).map((x) => ({ type: "asset" as const, id: x.id, title: `${x.tag} · ${x.name}`, subtitle: [x.serial_no, x.custodian || x.location].filter(Boolean).join(" · "), href: find(HREF.assets, "register", x.tag) })),
      ...o.items.filter((x) => `${x.code} ${x.supplier}`.toLowerCase().includes(q)).slice(0, 8).map((x) => ({ type: "order" as const, id: x.id, title: `${x.code} · ${x.supplier}`, subtitle: `${money(x.amount)} · ${x.status}`, href: find(HREF.purchases, "orders", x.code) })),
    ],
  };
}

// ═════════════ settings are read only; a change is asked of the School Admin ═════════════
export async function settingsView(inst: string) {
  const limit = await purchaseLimit(inst);
  return {
    items: [
      { key: "approval", setting: "Purchase approval", value: `Above ${money(limit)} needs the principal`, where: "Approval Workflow › Approval Levels" },
      { key: "bills", setting: "Bills to Finance", value: "Sent automatically when goods are received", where: "Approval Workflow › Approval Routing" },
      { key: "low", setting: "Low-stock alerts", value: "When an item reaches its reorder level", where: "Notification Settings › Trigger Rules" },
      { key: "quotes", setting: "Quotations", value: "At least three for purchases above ₹25,000", where: "Fixed inventory rule" },
      { key: "vendors", setting: "Vendor checks", value: "GSTIN, PAN and bank account verified before quotations", where: "Inventory › Vendor Management" },
      { key: "exit", setting: "Staff exit clearance", value: "Cleared only after allocated assets are returned", where: "HR › Staff Exit" },
    ],
  };
}
export async function requestChange(inst: string, profile: string, input: unknown) {
  const i = z.object({ setting: z.string().trim().max(30), change: z.string().trim().min(3, "Say what should change.").max(1000) }).strict().parse(input);
  const item = (await settingsView(inst)).items.find((x) => x.key === i.setting);
  if (!item) throw new HttpError(404, "Unknown setting.");
  const t = await raiseTicket(inst, profile, { category: "Other staff requests", subject: `Change a store setting: ${item.setting}`, details: `Now: ${item.value}\nChanged in: ${item.where}\n\nRequested change: ${i.change}` }, "Staff");
  check(await supabaseAdmin.from("hd_tickets").update({ assigned_name: "School Admin" }).eq("id", t.id).eq("institution_id", inst).select("id"));
  return { code: t.code };
}

// ═════════════ staff exit clearance (Store and assets) ═════════════
export const clearanceCheck = (held: { tag: string; name: string }[]) => (held.length ? `${held.slice(0, 3).map((a) => `${a.name} ${a.tag}`).join(", ")}${held.length > 3 ? ` and ${held.length - 3} more` : ""} not returned` : "No assets held");
export async function clearance(inst: string) {
  const ex = check(await supabaseAdmin.from("hr_exits").select("id, staff_id, last_day").eq("institution_id", inst).in("status", ["Approved", "Relieved"]).order("last_day")) as { id: string; staff_id: string; last_day: string }[];
  if (!ex.length) return { items: [] };
  const [cl, dir, held] = await Promise.all([supabaseAdmin.from("hr_clearance").select("exit_id, state").eq("dept", "Store").in("exit_id", ex.map((x) => x.id)), directory(inst), assetRows(inst)]);
  const C = new Map((check(cl) as { exit_id: string; state: string }[]).map((x) => [x.exit_id, x.state]));
  const W = new Map(dir.items.map((x) => [x.id, x]));
  return {
    items: ex.filter((x) => C.has(x.id) && C.get(x.id) !== "n/a").map((x) => {
      const w = W.get(x.staff_id); const mine = heldBy(held, x.staff_id, w?.name ?? "");
      return { id: x.id, staff_id: x.staff_id, name: w?.name ?? "", designation: w?.designation ?? "", last_day: x.last_day, check: clearanceCheck(mine), owes: mine.length > 0, state: C.get(x.id)! };
    }),
  };
}
export async function markCleared(inst: string, profile: string, id: string) {
  const row = (await clearance(inst)).items.find((x) => x.id === id);
  if (!row) throw new HttpError(404, "Not found.");
  if (row.staff_id === profile) throw new HttpError(403, "Someone else has to clear your own exit.");
  return clearDept(inst, id, { dept: "Store" });
}
