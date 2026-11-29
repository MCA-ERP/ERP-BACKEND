import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { purchaseLimit, ready131, itemExtras, withGst } from "./inv-shared";

/**
 * Where the store meets other portals: its takings and refunds in the Fee & Finance books, supplier bills held at invoice
 * matching, purchase requests big enough for the Principal, and what a parent is told about an order.
 */
export interface StoreMoney { date: string; voucher: string; narration: string; amount: number; mode: string; refund: boolean }
async function paged<T>(build: (from: number, to: number) => PromiseLike<{ data: unknown; error: { code?: string; message: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) { const r = (check((await build(from, from + 999)) as { data: T[] | null; error: { code?: string; message: string } | null }) ?? []) as T[]; out.push(...r); if (r.length < 1000) return out; }
}
/** Cash sales go to the cash book; UPI, card and online sales to the bank. A refund goes out the way the money came in. */
export function dailyStoreMoney(sales: { sold_on: string; amount: number; paid_by: string }[], refunds: { code: string; returned_on: string; refund: number; paid_by: string }[]): StoreMoney[] {
  const days = new Map<string, { date: string; mode: string; n: number; amount: number }>();
  for (const x of sales) {
    if (x.amount <= 0) continue;
    const mode = x.paid_by === "Cash" ? "Cash" : "Bank"; const k = `${x.sold_on}|${mode}`;
    const d = days.get(k) ?? { date: x.sold_on, mode, n: 0, amount: 0 };
    d.n++; d.amount += x.amount; days.set(k, d);
  }
  return [
    ...[...days.values()].map((d) => ({ date: d.date, voucher: `STORE-${d.date.replace(/-/g, "")}-${d.mode === "Cash" ? "CASH" : "BANK"}`, narration: `School store sales · ${d.n} bill${d.n === 1 ? "" : "s"} · ${d.mode === "Cash" ? "cash" : "bank"}`, amount: d.amount, mode: d.mode, refund: false })),
    ...refunds.filter((r) => r.refund > 0).map((r) => ({ date: r.returned_on, voucher: r.code, narration: "School store refund", amount: r.refund, mode: r.paid_by === "Cash" ? "Cash" : "Bank", refund: true })),
  ];
}
export async function storeMoney(inst: string): Promise<StoreMoney[]> {
  const sales = await paged<{ sold_on: string; amount: number; paid_by: string }>((a, b) => supabaseAdmin.from("store_bills").select("sold_on, amount, paid_by").eq("institution_id", inst).order("id").range(a, b));
  if (!(await ready131())) return dailyStoreMoney(sales, []);
  const refunds = await paged<{ code: string; returned_on: string; refund: number; b: { paid_by: string } | { paid_by: string }[] | null }>((a, b) => supabaseAdmin.from("store_returns").select("code, returned_on, refund, b:bill_id(paid_by)").eq("institution_id", inst).gt("refund", 0).order("id").range(a, b));
  return dailyStoreMoney(sales, refunds.map((r) => ({ ...r, paid_by: (Array.isArray(r.b) ? r.b[0] : r.b)?.paid_by ?? "Cash" })));
}

/** Why a Finance expense must wait: it is the bill of a goods receipt whose invoice the store has held. Null when it need not. */
export async function billHold(inst: string, expenseId: string): Promise<string | null> {
  const g = await supabaseAdmin.from("inv_grns").select("po_id, code").eq("institution_id", inst).eq("expense_id", expenseId).limit(1);
  if (g.error) return null; // before migration 130 no expense is tied to a receipt
  const row = (g.data as { po_id: string | null; code: string }[] | null)?.[0];
  if (!row?.po_id) return null;
  const held = check(await supabaseAdmin.from("inv_bills").select("bill_no").eq("institution_id", inst).eq("po_id", row.po_id).eq("decision", "Held").limit(1)) as { bill_no: string }[];
  return held.length ? `The store has held bill ${held[0]!.bill_no} (${row.code}) at invoice matching. It can be paid once the store releases it.` : null;
}

export interface BigRequest { id: string; code: string; item: string; qty: number; department: string; requested_by: string; requested_on: string; reason: string; value: number }
/** What a purchase request is worth at the item's current rate, with GST. */
export const requestValue = (qty: number, price: number, gst: number) => withGst([{ qty, price, gst_pct: gst }]);
/** Requests waiting for a decision that are worth more than the school's limit: these are the Principal's. */
export async function requestsOverLimit(inst: string): Promise<BigRequest[]> {
  const more = await ready131();
  const [r, limit, extra] = await Promise.all([
    supabaseAdmin.from("inv_requests").select(`id, code, qty, department, requested_by, requested_on${more ? ", reason" : ""}, item_id, i:item_id(name, unit_price)`).eq("institution_id", inst).eq("status", "Pending approval").order("requested_on").limit(500),
    purchaseLimit(inst), itemExtras(inst),
  ]);
  type R = { id: string; code: string; qty: number; department: string; requested_by: string; requested_on: string; reason?: string; item_id: string; i: { name: string; unit_price: number } | { name: string; unit_price: number }[] | null };
  return ((check(r) ?? []) as unknown as R[]).map((x) => { const i = Array.isArray(x.i) ? x.i[0] : x.i; return { id: x.id, code: x.code, item: i?.name ?? "", qty: x.qty, department: x.department, requested_by: x.requested_by, requested_on: x.requested_on, reason: x.reason ?? "", value: requestValue(x.qty, i?.unit_price ?? 0, extra.get(x.item_id)?.gst_pct ?? 0) }; }).filter((x) => x.value > limit);
}

/** What the parent app says about a paid order waiting at the store. */
export function parentCollect(b: { sold_at: string; collected_on?: string | null; ready_on?: string | null }): string {
  if (b.collected_on === undefined || b.sold_at !== "Parent app") return "";
  if (b.collected_on) return "Collected";
  if (b.ready_on === undefined) return "Collect from the school store";
  return b.ready_on ? "Ready to collect at the school store" : "Being packed";
}
