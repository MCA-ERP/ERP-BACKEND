import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import * as iv from "../school/inv.service";
import * as iv2 from "../school/inv2.service";
import * as lb2 from "../school/lib2.service";
import { roster } from "../school/student-mgmt.service";
import { tellParents } from "../school/gate-shared";
import { giveBack, itemExtras, moveStock, need130, need131, ready130, ready131, takeStock } from "../school/inv-shared";
import { confirmations } from "../admissions/admissions.service";

/**
 * The school store: uniforms and book kits (stock items of the School Admin's inventory), counter bills, returns and
 * exchanges, and the orders parents paid for in the parent app.
 */
const uid = z.string().uuid("Invalid id.");
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const addDays = (d: string, n: number) => new Date(Date.parse(d + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
const one = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? v[0] ?? null : v ?? null);
async function paged<T>(build: (from: number, to: number) => PromiseLike<{ data: unknown; error: { code?: string; message: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) { const r = (check((await build(from, from + 999)) as { data: T[] | null; error: { code?: string; message: string } | null }) ?? []) as T[]; out.push(...r); if (r.length < 1000) return out; }
}

/** Uniform sizes and kits at or below this many are flagged in the school store. */
export const LOW_AT = 10;
export const isUniform = (category: string) => /uniform/i.test(category);
export const isKit = (name: string, category: string) => /book|notebook|stationery|kit/i.test(category) && /\b(set|sets|kit|kits)\b/i.test(name);
export const kitType = (name: string) => (/notebook/i.test(name) ? "Notebooks" : /textbook|book (set|kit)/i.test(name) ? "Books" : "Stationery");
/** A size written at the end of the name ("Shirt 24") when the item has no size of its own. */
export const sizeIn = (name: string) => /(?:size\s*)?\b(\d{2}|XS|S|M|L|XL|XXL)\s*$/.exec(name)?.[1] ?? "";

export interface ShopItem { id: string; sku: string; name: string; base: string; category: string; size: string; sold_for: string; gst_pct: number; price: number; in_stock: number; reorder_at: number; supplier_id: string | null; status: "In stock" | "Low stock" | "Out of stock" }
async function shopItems(inst: string): Promise<ShopItem[]> {
  const [base, extra] = await Promise.all([lb2.items(inst), itemExtras(inst)]);
  return base.items.map((x) => {
    const e = extra.get(x.id); const size = e?.size || sizeIn(x.name);
    return { id: x.id, sku: x.code, name: x.name, base: e?.size ? x.name : x.name.replace(/[\s,·-]*(?:size\s*)?\b(\d{2}|XS|S|M|L|XL|XXL)\s*$/, ""), category: x.category === "—" ? "" : x.category, size, sold_for: e?.sold_for || "All", gst_pct: e?.gst_pct ?? 0, price: x.unit_price, in_stock: x.in_stock, reorder_at: x.reorder_at, supplier_id: e?.supplier_id ?? null, status: x.in_stock <= 0 ? "Out of stock" : x.in_stock <= LOW_AT ? "Low stock" : "In stock" };
  });
}
const bySize = (a: ShopItem, b: ShopItem) => a.base.localeCompare(b.base) || a.size.localeCompare(b.size, undefined, { numeric: true });

// ═════════════ uniforms ═════════════
export async function uniforms(inst: string) {
  const on = today();
  const [all, sup, winter, delivery] = await Promise.all([
    shopItems(inst),
    supabaseAdmin.from("inv_suppliers").select("id, name").eq("institution_id", inst),
    supabaseAdmin.from("calendar_events").select("title, event_date").eq("institution_id", inst).eq("published", true).ilike("title", "%winter uniform%").gte("event_date", addDays(on, -30)).order("event_date").limit(1),
    supabaseAdmin.from("inv_quotes").select("supplier_id, delivery_days, r:rfq_id!inner(institution_id)").eq("r.institution_id", inst).limit(2000),
  ]);
  const items = all.filter((x) => isUniform(x.category)).sort(bySize);
  const count = new Map<string, number>(); for (const x of items) if (x.supplier_id) count.set(x.supplier_id, (count.get(x.supplier_id) ?? 0) + 1);
  const main = [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const supplier = (check(sup) as { id: string; name: string }[]).find((s) => s.id === main)?.name ?? "";
  const days = (check(delivery) as unknown as { supplier_id: string; delivery_days: number }[]).filter((q) => q.supplier_id === main).map((q) => q.delivery_days);
  const w = (winter.error ? [] : (winter.data as { title: string; event_date: string }[]))[0];
  return {
    items, uniform_items: new Set(items.map((x) => x.base)).size, sizes: items.length, low: items.filter((x) => x.status !== "In stock").length,
    winter: w ? w.event_date : null, supplier, delivery_days: days.length ? Math.round(days.reduce((n, d) => n + d, 0) / days.length) : null,
  };
}
export async function updateShopItem(inst: string, id: string, input: unknown) {
  await need131();
  const i = z.object({ size: z.string().trim().max(10), sold_for: z.string().trim().max(30), gst_pct: z.number().int().min(0).max(40) }).strict().parse(input);
  const r = check(await supabaseAdmin.from("inv_items").update(i).eq("id", id).eq("institution_id", inst).select("id")) as unknown[];
  if (!r.length) throw new HttpError(404, "Item not found."); return { ok: true };
}
/** Raises a purchase request for every low uniform size that does not already have one open. */
export async function reorderLowSizes(inst: string, by: string) {
  const [low, open] = await Promise.all([
    shopItems(inst).then((x) => x.filter((y) => isUniform(y.category) && y.status !== "In stock")),
    supabaseAdmin.from("inv_requests").select("item_id").eq("institution_id", inst).in("status", ["Pending approval", "Approved"]).limit(5000),
  ]);
  const have = new Set((check(open) as { item_id: string }[]).map((x) => x.item_id));
  const want = low.filter((x) => !have.has(x.id));
  if (!want.length) throw new HttpError(409, low.length ? "Every low size already has a purchase request." : "No uniform size is low.");
  const more = await ready131();
  for (const x of want) {
    const made = (await iv.addRequest(inst, { item_id: x.id, qty: Math.max(1, Math.max(x.reorder_at, LOW_AT) * 2 - x.in_stock), department: "School store", requested_by: by })) as unknown as { id: string };
    if (more) check(await supabaseAdmin.from("inv_requests").update({ reason: `Low uniform size ${x.size}`.trim() }).eq("id", made.id).eq("institution_id", inst).select("id"));
  }
  return { raised: want.length };
}

// ═════════════ book and stationery kits ═════════════
export async function kits(inst: string) {
  const all = await shopItems(inst);
  // children confirmed through Admissions get a kit kept aside; the count is the Admissions portal's own
  const confirmed = await confirmations(inst).then((x) => x.items.filter((c) => c.confirmed).length, () => null);
  return { confirmed, items: all.filter((x) => isKit(x.name, x.category)).sort((a, b) => a.sku.localeCompare(b.sku, undefined, { numeric: true })).map((x) => ({ ...x, type: kitType(x.name) })) };
}

// ═════════════ bills ═════════════
interface Bill { id: string; code: string; student_id: string | null; student: string; class_label: string; items: string; amount: number; paid_by: string; sold_at: string; sold_on: string; lines: { item_id: string; item: string; qty: number; price: number; returned: number }[] }
async function billBook(inst: string) {
  const more = await ready131();
  const [b, l, all, ro, r] = await Promise.all([
    paged<{ id: string; code: string; student_id: string | null; amount: number; paid_by: string; sold_at: string; sold_on: string }>((p, q) => supabaseAdmin.from("store_bills").select("id, code, student_id, amount, paid_by, sold_at, sold_on").eq("institution_id", inst).order("id").range(p, q)),
    paged<{ bill_id: string; item_id: string; qty: number; price: number }>((p, q) => supabaseAdmin.from("store_bill_lines").select("bill_id, item_id, qty, price, b:bill_id!inner(institution_id)").eq("b.institution_id", inst).order("bill_id").order("item_id").range(p, q)),
    shopItems(inst), roster(inst),
    more ? paged<{ id: string; code: string; bill_id: string; item_id: string; qty: number; rtype: string; new_item_id: string | null; refund: number; reason: string; returned_on: string }>((p, q) => supabaseAdmin.from("store_returns").select("id, code, bill_id, item_id, qty, rtype, new_item_id, refund, reason, returned_on").eq("institution_id", inst).order("id").range(p, q)) : Promise.resolve([]),
  ]);
  const I = new Map(all.map((x) => [x.id, x])); const K = new Map(ro.items.map((x) => [x.id, x]));
  const label = (id: string) => { const x = I.get(id); return x ? `${x.base}${x.size ? ` · ${x.size}` : ""}` : "Item"; };
  const L = new Map<string, typeof l>(); for (const x of l) L.set(x.bill_id, [...(L.get(x.bill_id) ?? []), x]);
  const bills: Bill[] = b.map((x) => {
    const s = x.student_id ? K.get(x.student_id) : null; const lines = L.get(x.id) ?? [];
    return { ...x, student: x.student_id ? s?.name ?? "" : "Walk-in", class_label: s?.class_label ?? "", items: lines.map((y) => `${label(y.item_id)}${y.qty > 1 ? ` ×${y.qty}` : ""}`).join("; "), lines: lines.map((y) => ({ item_id: y.item_id, item: label(y.item_id), qty: y.qty, price: y.price, returned: r.filter((z2) => z2.bill_id === x.id && z2.item_id === y.item_id).reduce((n, z2) => n + z2.qty, 0) })) };
  }).sort((a, c) => c.sold_on.localeCompare(a.sold_on) || c.code.localeCompare(a.code, undefined, { numeric: true }));
  return { bills, items: all, roster: ro.items, returns: r, label };
}

// ═════════════ counter sale ═════════════
export async function counter(inst: string) {
  const { bills, items, roster: ro } = await billBook(inst);
  const stu = ro.filter((x) => x.status === "Enrolled");
  return {
    students: stu.map((x) => ({ id: x.id, name: x.name, class_label: x.class_label, admission_no: x.registration_no })),
    items: items.filter((x) => x.price > 0 && (isUniform(x.category) || /book|notebook|stationery|kit/i.test(x.category))).sort(bySize),
    bills: bills.slice(0, 10),
  };
}
export async function sell(inst: string, input: unknown) {
  const i = z.object({ student_id: uid.nullable(), item_id: uid, qty: z.number().int().min(1, "Enter the quantity.").max(10000), paid_by: z.enum(["UPI", "Cash", "Card"]) }).strict().parse(input);
  const made = await iv2.addStoreBill(inst, { student_id: i.student_id, paid_by: i.paid_by, sold_at: "Counter", lines: [{ item_id: i.item_id, qty: i.qty }] });
  const bill = (await billBook(inst)).bills.find((x) => x.code === made.code);
  // the bill is sent to the parent in the parent app; a message that cannot be sent does not undo the sale
  const sent = i.student_id ? await tellParents(inst, i.student_id, `School store bill ${made.code}`, `${bill?.items ?? "Items"} · ₹${made.amount.toLocaleString("en-IN")} paid by ${i.paid_by}.`).catch(() => 0) : 0;
  return { code: made.code, amount: made.amount, sent, bill };
}

// ═════════════ sales and returns ═════════════
export async function sales(inst: string) {
  const { bills, items, returns, label } = await billBook(inst);
  const now = today(); const ys = `${Number(now.slice(5, 7)) >= 4 ? now.slice(0, 4) : Number(now.slice(0, 4)) - 1}-04-01`;
  const year = bills.filter((x) => x.sold_on >= ys); const month = bills.filter((x) => x.sold_on.startsWith(now.slice(0, 7)));
  const sold = new Map<string, number>(); for (const b of month) for (const l of b.lines) { const n = items.find((x) => x.id === l.item_id)?.base ?? "Item"; sold.set(n, (sold.get(n) ?? 0) + l.qty); }
  const shelf = items.filter((x) => isUniform(x.category) || isKit(x.name, x.category));
  const B = new Map(bills.map((x) => [x.id, x]));
  return {
    year_total: year.reduce((n, x) => n + x.amount, 0), year_bills: year.length, month_total: month.reduce((n, x) => n + x.amount, 0), month_bills: month.length,
    top: [...sold.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "", stock_value: shelf.reduce((n, x) => n + x.in_stock * x.price, 0), low: items.filter((x) => isUniform(x.category) && x.status !== "In stock").length,
    can_return: await ready131(),
    bills: bills.slice(0, 1000),
    items: shelf.concat(items.filter((x) => !shelf.includes(x) && x.price > 0 && /book|notebook|stationery/i.test(x.category))).map((x) => ({ id: x.id, name: label(x.id), base: x.base, price: x.price, in_stock: x.in_stock })),
    returns: [...returns].sort((a, b) => b.returned_on.localeCompare(a.returned_on) || b.code.localeCompare(a.code)).map((r) => ({ id: r.id, code: r.code, date: r.returned_on, student: B.get(r.bill_id)?.student ?? "", bill: B.get(r.bill_id)?.code ?? "", what: `${label(r.item_id)}${r.qty > 1 ? ` ×${r.qty}` : ""}${r.new_item_id ? ` exchanged for ${label(r.new_item_id)}` : ""}${r.reason ? ` (${r.reason})` : ""}`, type: r.rtype, refund: r.refund })),
  };
}
/** Takes goods back against a bill: stock goes up and either money is refunded or another item is given at the same price. */
export async function takeBack(inst: string, me: string, billId: string, input: unknown) {
  await need131();
  const i = z.object({ item_id: uid, qty: z.number().int().min(1).max(10000), type: z.enum(["Refund", "Exchange"]), new_item_id: uid.nullable().optional(), reason: z.string().trim().max(160).default("") }).strict().parse(input);
  const bill = check(await supabaseAdmin.from("store_bills").select("id").eq("id", billId).eq("institution_id", inst).maybeSingle());
  if (!bill) throw new HttpError(404, "Bill not found.");
  const line = check(await supabaseAdmin.from("store_bill_lines").select("qty, price").eq("bill_id", billId).eq("item_id", i.item_id).maybeSingle()) as { qty: number; price: number } | null;
  if (!line) throw new HttpError(400, "That item is not on this bill.");
  const back = async () => (check(await supabaseAdmin.from("store_returns").select("qty").eq("institution_id", inst).eq("bill_id", billId).eq("item_id", i.item_id)) as { qty: number }[]).reduce((n, x) => n + x.qty, 0);
  const left = line.qty - (await back());
  if (i.qty > left) throw new HttpError(409, left > 0 ? `Only ${left} can still be returned.` : "That has already been returned.");
  let swap: string | null = null;
  if (i.type === "Exchange") {
    if (!i.new_item_id) throw new HttpError(400, "Choose what is given instead.");
    const n = check(await supabaseAdmin.from("inv_items").select("id, unit_price").eq("id", i.new_item_id).eq("institution_id", inst).maybeSingle()) as { id: string; unit_price: number } | null;
    if (!n) throw new HttpError(404, "Item not found.");
    if (n.unit_price !== line.price) throw new HttpError(409, "The prices differ. Refund this item and make a new bill.");
    swap = n.id;
    await takeStock(inst, [{ item_id: swap, qty: i.qty }]);
  }
  let made: { id: string; code: string };
  try {
    made = check(await supabaseAdmin.from("store_returns").insert({ institution_id: inst, bill_id: billId, item_id: i.item_id, qty: i.qty, rtype: i.type, new_item_id: swap, refund: i.type === "Refund" ? i.qty * line.price : 0, reason: i.reason, returned_on: today(), created_by: me }).select("id, code").single()) as { id: string; code: string };
    // two desks returning the same goods at once: the one that goes over the bill is undone
    if ((await back()) > line.qty) { check(await supabaseAdmin.from("store_returns").delete().eq("id", made.id).eq("institution_id", inst).select("id")); throw new HttpError(409, "That has already been returned."); }
  } catch (e) { if (swap) await giveBack(inst, [{ item_id: swap, qty: i.qty }]); throw e; }
  await moveStock(inst, i.item_id, i.qty);
  return { code: made.code };
}

// ═════════════ parent orders: packed, ready, handed over ═════════════
export const orderState = (b: { collected_on?: string | null; ready_on?: string | null }) => (b.collected_on ? "Collected" : b.ready_on ? "Ready to collect" : "Packing");
export async function parentOrders(inst: string) {
  if (!(await ready130())) return { tracking: false, items: [], ready: 0, packing: 0, week: 0 };
  const more = await ready131(); const now = today(); const since = addDays(now, -60);
  const [{ bills }, marks, codes] = await Promise.all([
    billBook(inst),
    paged<{ id: string; collected_on: string | null; ready_on?: string | null }>((p, q) => supabaseAdmin.from("store_bills").select(`id, collected_on${more ? ", ready_on" : ""}`).eq("institution_id", inst).eq("sold_at", "Parent app").order("id").range(p, q) as unknown as PromiseLike<{ data: unknown; error: null }>),
    more ? supabaseAdmin.from("parent_store_orders").select("bill_id, code").eq("institution_id", inst).not("bill_id", "is", null).order("created_at", { ascending: false }).limit(2000) : Promise.resolve({ data: [], error: null }),
  ]);
  const M = new Map(marks.map((m) => [m.id, m])); const C = new Map(((check(codes) ?? []) as { bill_id: string; code: string }[]).map((c) => [c.bill_id, c.code]));
  const items = bills.filter((b) => b.sold_at === "Parent app" && M.has(b.id)).map((b) => { const m = M.get(b.id)!; return { id: b.id, code: C.get(b.id) ?? b.code, date: b.sold_on, student: b.student, class_label: b.class_label, items: b.items, amount: b.amount, paid_by: b.paid_by, status: orderState(m), collected_on: m.collected_on, ready_on: m.ready_on ?? null }; })
    .filter((x) => x.status !== "Collected" || (x.collected_on ?? "") >= since);
  return { tracking: more, items, ready: items.filter((x) => x.status === "Ready to collect").length, packing: items.filter((x) => x.status === "Packing").length, week: items.filter((x) => x.status === "Collected" && (x.collected_on ?? "") >= addDays(now, -6)).length };
}
export async function markReady(inst: string, id: string) {
  await need131();
  const r = check(await supabaseAdmin.from("store_bills").update({ ready_on: today() }).eq("id", id).eq("institution_id", inst).eq("sold_at", "Parent app").is("ready_on", null).is("collected_on", null).select("id, code, student_id")) as { id: string; code: string; student_id: string | null }[];
  if (!r.length) throw new HttpError(409, "That order is already ready.");
  const told = r[0]!.student_id ? await tellParents(inst, r[0]!.student_id, "School store order ready", `Your school store order (bill ${r[0]!.code}) is packed. Please collect it at the school store counter.`).catch(() => 0) : 0;
  return { ok: true, told };
}
export async function handOver(inst: string, id: string) {
  await need130();
  const r = check(await supabaseAdmin.from("store_bills").update({ collected_on: today() }).eq("id", id).eq("institution_id", inst).eq("sold_at", "Parent app").is("collected_on", null).select("id")) as unknown[];
  if (!r.length) throw new HttpError(409, "That order is already collected."); return { ok: true };
}
