import { supabaseAdmin } from "../../../db/client";
import { scopeRule } from "../../lib/assist-scope";
import { HttpError } from "../../lib/http-error";
import type { AssistAction } from "../admin/assist-actions";
import { runAgent } from "../admin/assist-agent";
import type { ChatMessage } from "../admin/assist.service";
import { MODEL, NOT_SET, limit, provider, tidy } from "../admin/assist.service";
import * as s from "./inventory.service";

/**
 * The assistant inside the Inventory & Assets portal. Its tools read the school's stock, purchases, assets and
 * maintenance (the school and the person come from the signed-in account, never from the question), carry no bank or
 * phone numbers, and change nothing.
 */
const trim = (v: unknown, max = 9000) => { const t = JSON.stringify(v); return t.length > max ? t.slice(0, max) + "…[cut]" : t; };

const TOOLS = [
  { name: "store_today", description: "The store today: low and out of stock items, orders on the way with their value, assets and book value, services due and open repairs.", parameters: { type: "object", properties: {} } },
  { name: "items", description: "Stock items with quantity on hand, reorder level, rate and status. Optional search by item name, code, category or location.", parameters: { type: "object", properties: { search: { type: "string" } } } },
  { name: "purchase_orders", description: "Purchase orders with supplier, items, amount and status. Optional search by order number, supplier or item.", parameters: { type: "object", properties: { search: { type: "string" } } } },
  { name: "assets", description: "Asset register with tag, name, location, holder, book value and status. Optional search by tag, name, serial number or holder.", parameters: { type: "object", properties: { search: { type: "string" } } } },
  { name: "maintenance", description: "Open repair requests and the service schedule with due dates.", parameters: { type: "object", properties: {} } },
  { name: "my_notifications", description: "What needs the store in-charge's attention now.", parameters: { type: "object", properties: {} } },
  { name: "portal_guide", description: "Every page of the Inventory & Assets portal with its address. Call it to explain where something is or to find an address for open_page_link.", parameters: { type: "object", properties: {} } },
  { name: "open_page_link", description: "Offer a button that opens an Inventory & Assets portal page, using an address from portal_guide.", parameters: { type: "object", properties: { href: { type: "string" }, label: { type: "string" }, go: { type: "boolean", description: "true when the person asked to open the page" } }, required: ["href"] } },
] as const;

/** Only the portal's own pages can be offered as a link. */
export const portalLink = (href: string, guide: string) => /^\/inventory(\/[a-z0-9-]+){0,2}(\?[a-z0-9=&_-]*)?$/i.test(href) && (guide.includes(`(${href.split("?")[0]})`) || href.split("?")[0] === "/inventory");

async function runTool(inst: string, me: string, name: string, input: Record<string, unknown>, actions: AssistAction[], guide: string): Promise<string> {
  try {
    const q = String(input.search ?? "").toLowerCase();
    const hit = (text: string) => !q || text.toLowerCase().includes(q);
    if (name === "store_today") return trim(await s.dashboard(inst));
    if (name === "items") { const c = await s.stock(inst); const items = c.items.filter((x) => hit(`${x.name} ${x.code} ${x.category} ${x.location}`)); return trim({ totals: c.totals, matches: items.length, items: items.slice(0, 60).map((x) => ({ code: x.code, item: x.name, category: x.category, on_hand: x.in_stock, unit: x.unit, reorder_at: x.reorder_at, rate: x.unit_price, status: x.status })) }); }
    if (name === "purchase_orders") { const c = await s.orders(inst); const items = c.items.filter((x) => hit(`${x.code} ${x.supplier} ${x.summary}`)); return trim({ principal_limit: c.limit, matches: items.length, orders: items.slice(0, 40).map((x) => ({ order: x.code, supplier: x.supplier, items: x.summary, amount: x.amount, status: x.status, raised: x.raised_on, delivery_by: x.delivery_by })) }); }
    if (name === "assets") { const c = await s.assets(inst); const items = c.items.filter((x) => hit(`${x.tag} ${x.name} ${x.serial_no} ${x.custodian}`)); return trim({ totals: c.totals, matches: items.length, assets: items.slice(0, 60).map((x) => ({ tag: x.tag, name: x.name, location: x.location, holder: x.custodian, book_value: x.book_value, status: x.status })) }); }
    if (name === "maintenance") { const c = await s.upkeep(inst); return trim({ repairs: c.repairs.slice(0, 40).map((r) => ({ asset: r.asset, location: r.location, problem: r.details, from: r.source, status: r.status, date: r.due })), services: c.services.slice(0, 40).map((r) => ({ job: r.job, asset: r.asset, due: r.due, status: r.status })) }); }
    if (name === "my_notifications") return trim((await s.notifications(inst, me)).items.map((n) => ({ title: n.title, detail: n.note, unread: !n.read })));
    if (name === "portal_guide") return guide || "No page list was sent.";
    if (name === "open_page_link") {
      const href = String(input.href ?? "");
      if (!portalLink(href, guide)) return "That address is not in the portal. Call portal_guide and use an address from it.";
      actions.push({ kind: "link", label: String(input.label ?? "Open page").slice(0, 60), href, go: input.go === true });
      return "Button added.";
    }
    return `Unknown tool '${name}'.`;
  } catch (err) {
    return `Error: ${err instanceof Error ? err.message : "the lookup failed"}`;
  }
}

export async function inventoryChat(messages: ChatMessage[], page: string | undefined, guide: string, inst: string, me: string, roleLabel: string): Promise<{ reply: string; actions: AssistAction[] }> {
  const which = provider();
  if (!which) throw new HttpError(503, NOT_SET);
  await limit(me);
  const { data } = await supabaseAdmin.from("institutions").select("name").eq("id", inst).maybeSingle();
  const school = (data as { name: string } | null)?.name ?? "the school";
  const system = [
    `You are MCA Assist, the assistant inside the Inventory & Assets portal of ${school}, on the My Class Assist school ERP. You are talking to ${roleLabel || "the store in-charge"}. You know this portal and the school's stock, suppliers, purchases, assets and maintenance.`,
    "You have read-only tools for this school's store and asset records. For ANY question about items, stock, orders, suppliers, assets, repairs, services or notifications, call the tools and answer from what they return. Never guess or invent a number, name or date.",
    "When someone asks to open or go to a page (in English, Hindi or Telugu), call portal_guide if you need the address, then open_page_link with go=true, and confirm in one short line. Do not say a page is open unless you called the tool. When someone asks how to find a page, answer in one line with the bold path and call open_page_link.",
    "Answer directly and briefly in plain language. Write **bold** around page names and menu paths, joined with arrows. Use short lines or simple lists; never markdown tables, pipes or headings, and never write HTML. Reply in the language the person wrote or spoke in (English, Hindi or Telugu); keep page names in English. Never show ids or UUIDs. Dates like 12 Oct 2026.",
    page ? `The person is currently on: ${page}` : "",
    scopeRule("Inventory & Assets portal", "this school's stock, school store, suppliers, purchases, quotations, goods receipt, assets, allocation, maintenance and how to use the portal", "student marks, fees, payroll or salaries, admission decisions, the platform or other schools"),
  ].filter(Boolean).join("\n\n");
  try {
    const out = await runAgent({ provider: which, model: MODEL(), system, messages: messages.slice(-12), user: { permissions: [] }, tools: TOOLS as never, run: (n, i, ac) => runTool(inst, me, n, i, ac, guide) });
    return { reply: tidy(out.text) || "I could not come up with an answer. Try asking in another way.", actions: out.actions };
  } catch (err) {
    const status = (err as { status?: number }).status;
    console.error("Inventory assistant failed:", status, err instanceof Error ? err.message.slice(0, 300) : err);
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, status === 401 || status === 403 ? "The AI assistant's key was rejected. Ask the platform team to check the key on the server." : status === 429 ? "The AI assistant is busy right now. Try again in a minute." : "The AI assistant could not answer right now. Try again in a moment.");
  }
}
