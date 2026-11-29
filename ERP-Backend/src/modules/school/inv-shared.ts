import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { directory } from "./hr.service";

/**
 * The parts of the inventory that the School Admin module, the Inventory & Assets portal, the Parent school store, the
 * Principal's approvals and HR exit clearance all rely on: safe stock changes, the purchase approval limit, the bill that
 * goes to Fee & Finance and the assets a staff member still holds.
 */
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

// ═════════════ migration 130 ═════════════
export const NEEDS_130 = "This needs a database update (migration 130) that has not been applied yet.";
let upgraded = false;
export async function ready130() { if (!upgraded) upgraded = !(await supabaseAdmin.from("store_bills").select("collected_on").limit(1)).error; return upgraded; }
export async function need130() { if (!(await ready130())) throw new HttpError(409, NEEDS_130); }

// ═════════════ migration 131 ═════════════
export const NEEDS_131 = "This needs a database update (migration 131) that has not been applied yet.";
let upgraded131 = false;
export async function ready131() { if (!upgraded131) upgraded131 = !(await supabaseAdmin.from("store_returns").select("id").limit(1)).error; return upgraded131; }
export async function need131() { if (!(await ready131())) throw new HttpError(409, NEEDS_131); }

/** What a set of order or receipt lines comes to, with GST. */
export const withGst = (lines: { qty: number; price: number; gst_pct?: number | null }[]) => Math.round(lines.reduce((n, l) => n + (l.qty * l.price * (100 + (l.gst_pct ?? 0))) / 100, 0));

export interface ItemExtra { id: string; location: string; supplier_id: string | null; size: string; sold_for: string; gst_pct: number }
/** The item details added by migrations 130 and 131, by item id (empty before them). */
export async function itemExtras(inst: string): Promise<Map<string, ItemExtra>> {
  if (!(await ready130())) return new Map();
  const cols = "id, location, supplier_id" + ((await ready131()) ? ", size, sold_for, gst_pct" : "");
  const out: ItemExtra[] = [];
  for (let from = 0; ; from += 1000) { const r = check(await supabaseAdmin.from("inv_items").select(cols).eq("institution_id", inst).order("id").range(from, from + 999)) as unknown as Partial<ItemExtra>[]; out.push(...r.map((x) => ({ location: "Main store", supplier_id: null, size: "", sold_for: "", gst_pct: 0, ...x }) as ItemExtra)); if (r.length < 1000) break; }
  return new Map(out.map((x) => [x.id, x]));
}

// ═════════════ stock ═════════════
const TRIES = 12;
/**
 * Adds to (or takes from) an item's stock. The write only lands if the stock is still what was read, so two desks acting
 * at once can never lose a change or take the stock below zero.
 */
export async function moveStock(inst: string, itemId: string, delta: number): Promise<number> {
  for (let k = 0; k < TRIES; k++) {
    const i = check(await supabaseAdmin.from("inv_items").select("in_stock").eq("id", itemId).eq("institution_id", inst).maybeSingle()) as { in_stock: number } | null;
    if (!i) throw new HttpError(404, "Item not found.");
    const next = i.in_stock + delta;
    if (next < 0) throw new HttpError(409, `Only ${i.in_stock} in stock.`);
    const won = check(await supabaseAdmin.from("inv_items").update({ in_stock: next }).eq("id", itemId).eq("institution_id", inst).eq("in_stock", i.in_stock).select("id")) as unknown[];
    if (won.length) return next;
  }
  throw new HttpError(409, "The stock of this item is changing right now. Try again.");
}
/** Takes several items together: if one cannot be taken, the ones already taken go back. */
export async function takeStock(inst: string, lines: { item_id: string; qty: number }[]) {
  const done: { item_id: string; qty: number }[] = [];
  try { for (const l of lines) { await moveStock(inst, l.item_id, -l.qty); done.push(l); } }
  catch (e) { await giveBack(inst, done); throw e; }
}
export async function giveBack(inst: string, lines: { item_id: string; qty: number }[]) { for (const l of lines) await moveStock(inst, l.item_id, l.qty); }

// ═════════════ the purchase approval limit ═════════════
export const DEFAULT_LIMIT = 25000;
/** "Principal (above ₹25,000)" → 25000; "above ₹1 lakh" → 100000; no amount → null. */
export function amountIn(text: string): number | null {
  const m = /(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d+)?)\s*(lakh|lac|crore|k\b)?/i.exec(text);
  if (!m) return null;
  const n = Number(m[1]!.replace(/,/g, ""));
  const unit = (m[2] ?? "").toLowerCase();
  return Number.isFinite(n) ? Math.round(n * (unit === "lakh" || unit === "lac" ? 100000 : unit === "crore" ? 10000000 : unit === "k" ? 1000 : 1)) : null;
}
/** Orders above this go to the Principal. The School Admin sets it in Settings > Approval Levels, "Purchase order". */
export async function purchaseLimit(inst: string): Promise<number> {
  const r = check(await supabaseAdmin.from("school_settings").select("value").eq("institution_id", inst).eq("key", "approval_levels").maybeSingle()) as { value: { rows?: string[][] } } | null;
  const row = r?.value.rows?.find((x) => x[0] === "Purchase order");
  for (const cell of row ? [row[2], row[3], row[1]] : []) { const n = amountIn(cell ?? ""); if (n !== null) return n; }
  return DEFAULT_LIMIT;
}

// ═════════════ bills to Fee & Finance ═════════════
export const BILL_CATEGORY = "Store purchases";
async function billCategory(inst: string, head: string): Promise<string> {
  const find = async () => (check(await supabaseAdmin.from("fee_expense_categories").select("id").eq("institution_id", inst).ilike("name", head).limit(1)) as { id: string }[])[0]?.id;
  const have = await find();
  if (have) return have;
  const made = await supabaseAdmin.from("fee_expense_categories").insert({ institution_id: inst, name: head, monthly_budget: 0, approver: "Accountant" }).select("id").single();
  const id = made.error ? await find() : (made.data as { id: string }).id; // someone else made it first
  if (!id) throw new HttpError(500, "Could not set up the expense head.");
  return id;
}
/** Money the school owes waits in Fee & Finance > Expenses for the accountant. Returns the expense id. */
export async function raiseExpense(inst: string, voucher: string, payee: string, amount: number, actor: string | undefined, head: string): Promise<string> {
  const category_id = await billCategory(inst, head);
  const row = { institution_id: inst, category_id, paid_to: payee.slice(0, 120) || "Supplier", amount, spent_on: today(), raised_by: actor ?? null };
  let r = await supabaseAdmin.from("fee_expenses").insert({ ...row, voucher: voucher.slice(0, 30) }).select("id").single();
  if (r.error?.code === "23505") r = await supabaseAdmin.from("fee_expenses").insert(row).select("id").single(); // that voucher number is already used
  return (check(r) as { id: string }).id;
}
/** What arrived is owed to the supplier. One bill per goods receipt. */
export async function billToFinance(inst: string, grn: { id: string; code: string }, supplier: string, amount: number, actor?: string) {
  if (amount <= 0) return false;
  const id = await raiseExpense(inst, grn.code, supplier, amount, actor, BILL_CATEGORY);
  if (await ready130()) check(await supabaseAdmin.from("inv_grns").update({ expense_id: id }).eq("id", grn.id).eq("institution_id", inst).select("id"));
  return true;
}

// ═════════════ depreciation: straight line, by category ═════════════
const RATES: [RegExp, number][] = [[/furnitur/i, 10], [/\bit\b|computer|laptop|printer/i, 33], [/audio|visual|\bav\b/i, 25], [/\blab/i, 15], [/electric/i, 15], [/sport/i, 20], [/vehicle|\bbus/i, 15]];
export const DEFAULT_RATE = 15;
export const FLOOR_PCT = 5;
export const depreciationRate = (category: string) => RATES.find(([re]) => re.test(category))?.[1] ?? DEFAULT_RATE;
/** Cost less the category's rate for each year held (part years count), never below 5% of cost. */
export function depreciated(cost: number, purchasedOn: string, category: string, on: string = today()) {
  const years = Math.max(0, (Date.parse(on) - Date.parse(purchasedOn)) / (365.25 * 86400000));
  return Math.round(Math.max((cost * FLOOR_PCT) / 100, cost * (1 - (depreciationRate(category) / 100) * years)));
}

// ═════════════ where assets are ═════════════
export const place = (location: string, custodian: string) => (custodian ? `${location} · ${custodian}` : location);
/** Notes one move of an asset (nothing is noted before migration 131). */
export async function logMove(inst: string, assetId: string, from: string, to: string, by: string) {
  if (!(await ready131()) || from === to) return;
  check(await supabaseAdmin.from("inv_asset_moves").insert({ institution_id: inst, asset_id: assetId, moved_on: today(), from_place: from.slice(0, 220), to_place: to.slice(0, 220), by_name: by.slice(0, 120) }).select("id"));
}
/** A repaired asset goes back to use, or to the store, unless another repair is still open on it. */
export async function releaseAsset(inst: string, assetId: string | null | undefined) {
  if (!assetId) return;
  const open = check(await supabaseAdmin.from("inv_maintenance").select("id").eq("institution_id", inst).eq("asset_id", assetId).eq("kind", "Repairs").neq("status", "Done").neq("status", "Open").limit(1)) as unknown[];
  if (open.length) return;
  const a = check(await supabaseAdmin.from("inv_assets").select("location, custodian").eq("id", assetId).eq("institution_id", inst).eq("status", "Under repair").maybeSingle()) as { location: string; custodian: string } | null;
  if (a) check(await supabaseAdmin.from("inv_assets").update({ status: a.custodian || !/store/i.test(a.location) ? "In use" : "In store" }).eq("id", assetId).eq("institution_id", inst).select("id"));
}

// ═════════════ assets a staff member holds ═════════════
export interface Held { id: string; tag: string; name: string }
type AssetRow = Held & { custodian: string; custodian_id?: string | null; status: string };
/** An asset is held by a person when it is out of the store and allocated to them (by account, or by name). */
export function heldBy(assets: AssetRow[], staffId: string, staffName: string): Held[] {
  const n = staffName.trim().toLowerCase();
  return assets.filter((a) => a.status !== "In store" && (a.custodian_id ? a.custodian_id === staffId : !!n && a.custodian.trim().toLowerCase() === n)).map((a) => ({ id: a.id, tag: a.tag, name: a.name }));
}
export async function assetRows(inst: string): Promise<AssetRow[]> {
  const cols = "id, tag, name, custodian, status" + ((await ready130()) ? ", custodian_id" : "");
  const out: AssetRow[] = [];
  for (let from = 0; ; from += 1000) { const r = check(await supabaseAdmin.from("inv_assets").select(cols).eq("institution_id", inst).order("id").range(from, from + 999)) as unknown as AssetRow[]; out.push(...r); if (r.length < 1000) return out; }
}
export async function assetsHeld(inst: string, staffId: string): Promise<Held[]> {
  const [rows, dir] = await Promise.all([assetRows(inst), directory(inst)]);
  return heldBy(rows, staffId, dir.items.find((x) => x.id === staffId)?.name ?? "");
}
