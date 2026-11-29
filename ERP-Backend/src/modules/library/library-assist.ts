import { supabaseAdmin } from "../../../db/client";
import { scopeRule } from "../../lib/assist-scope";
import { HttpError } from "../../lib/http-error";
import type { AssistAction } from "../admin/assist-actions";
import { runAgent } from "../admin/assist-agent";
import type { ChatMessage } from "../admin/assist.service";
import { MODEL, NOT_SET, limit, provider, tidy } from "../admin/assist.service";
import * as lb2 from "../school/lib2.service";
import * as s from "./library.service";

/**
 * The assistant inside the Library portal. Its tools read the school's catalogue, loans and fines (the school and the
 * person come from the signed-in account, never from the question), carry no phone numbers, and change nothing.
 */
const trim = (v: unknown, max = 9000) => { const t = JSON.stringify(v); return t.length > max ? t.slice(0, max) + "…[cut]" : t; };

const TOOLS = [
  { name: "library_today", description: "The library today: books on loan, overdue (longest first with fines), issued and returned today, fines due, and copies by status.", parameters: { type: "object", properties: {} } },
  { name: "catalogue", description: "Titles with author, category and copies available. Optional search by title, author, category or ISBN.", parameters: { type: "object", properties: { search: { type: "string" } } } },
  { name: "loans", description: "Books out with the borrower, class, due date and status. Optional search by borrower, class or title.", parameters: { type: "object", properties: { search: { type: "string" } } } },
  { name: "unpaid_fines", description: "Fines not yet paid: member, book, reason and amount.", parameters: { type: "object", properties: {} } },
  { name: "my_notifications", description: "What needs the librarian's attention now.", parameters: { type: "object", properties: {} } },
  { name: "portal_guide", description: "Every page of the Library portal with its address. Call it to explain where something is or to find an address for open_page_link.", parameters: { type: "object", properties: {} } },
  { name: "open_page_link", description: "Offer a button that opens a Library portal page, using an address from portal_guide.", parameters: { type: "object", properties: { href: { type: "string" }, label: { type: "string" }, go: { type: "boolean", description: "true when the person asked to open the page" } }, required: ["href"] } },
] as const;

/** Only the portal's own pages can be offered as a link. */
export const portalLink = (href: string, guide: string) => /^\/library(\/[a-z0-9-]+){0,2}(\?[a-z0-9=&_-]*)?$/i.test(href) && (guide.includes(`(${href.split("?")[0]})`) || href.split("?")[0] === "/library");

async function runTool(inst: string, me: string, name: string, input: Record<string, unknown>, actions: AssistAction[], guide: string): Promise<string> {
  try {
    const q = String(input.search ?? "").toLowerCase();
    if (name === "library_today") return trim(await s.dashboard(inst));
    if (name === "catalogue") { const c = await s.catalogue(inst); const items = c.items.filter((b) => !q || `${b.title} ${b.author} ${b.category} ${b.isbn}`.toLowerCase().includes(q)); return trim({ titles: c.titles, copies: c.copies, available: c.available, matches: items.length, items: items.slice(0, 60).map((b) => ({ title: b.title, author: b.author, category: b.category, available: b.available, copies: b.copies })) }); }
    if (name === "loans") { const items = (await lb2.issues(inst, "out")).items.filter((l) => !q || `${l.member} ${l.group} ${l.book}`.toLowerCase().includes(q)); return trim({ count: items.length, loans: items.slice(0, 60).map((l) => ({ book: l.book, accession: l.acc_no, borrower: l.member, class: l.group, issued: l.issued_on, due: l.due_on, status: l.status })) }); }
    if (name === "unpaid_fines") { const items = (await lb2.fines(inst)).items.filter((f) => f.status === "Unpaid"); return trim({ count: items.length, total: items.reduce((n, f) => n + f.amount, 0), fines: items.slice(0, 60).map((f) => ({ member: f.member, class: f.group, book: f.book, reason: f.reason, amount: f.amount })) }); }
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

export async function libraryChat(messages: ChatMessage[], page: string | undefined, guide: string, inst: string, me: string, roleLabel: string): Promise<{ reply: string; actions: AssistAction[] }> {
  const which = provider();
  if (!which) throw new HttpError(503, NOT_SET);
  await limit(me);
  const { data } = await supabaseAdmin.from("institutions").select("name").eq("id", inst).maybeSingle();
  const school = (data as { name: string } | null)?.name ?? "the school";
  const system = [
    `You are MCA Assist, the assistant inside the Library portal of ${school}, on the My Class Assist school ERP. You are talking to ${roleLabel || "the librarian"}. You know this portal and the school's catalogue, members, loans and fines.`,
    "You have read-only tools for this school's library records. For ANY question about books, copies, loans, overdue books, borrowers, fines or notifications, call the tools and answer from what they return. Never guess or invent a number, name or date.",
    "When someone asks to open or go to a page (in English, Hindi or Telugu), call portal_guide if you need the address, then open_page_link with go=true, and confirm in one short line. Do not say a page is open unless you called the tool. When someone asks how to find a page, answer in one line with the bold path and call open_page_link.",
    "Answer directly and briefly in plain language. Write **bold** around page names and menu paths, joined with arrows. Use short lines or simple lists; never markdown tables, pipes or headings, and never write HTML. Reply in the language the person wrote or spoke in (English, Hindi or Telugu); keep page names in English. Never show ids or UUIDs. Dates like 12 Oct 2026.",
    page ? `The person is currently on: ${page}` : "",
    scopeRule("Library portal", "this school's books, categories, copies, barcodes, library members, issues, returns, reservations, library fines and how to use the portal", "student marks, fees other than library fines, payroll or salaries, admission decisions, the platform or other schools"),
  ].filter(Boolean).join("\n\n");
  try {
    const out = await runAgent({ provider: which, model: MODEL(), system, messages: messages.slice(-12), user: { permissions: [] }, tools: TOOLS as never, run: (n, i, ac) => runTool(inst, me, n, i, ac, guide) });
    return { reply: tidy(out.text) || "I could not come up with an answer. Try asking in another way.", actions: out.actions };
  } catch (err) {
    const status = (err as { status?: number }).status;
    console.error("Library assistant failed:", status, err instanceof Error ? err.message.slice(0, 300) : err);
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, status === 401 || status === 403 ? "The AI assistant's key was rejected. Ask the platform team to check the key on the server." : status === 429 ? "The AI assistant is busy right now. Try again in a minute." : "The AI assistant could not answer right now. Try again in a moment.");
  }
}
