import { scopeRule } from "../../lib/assist-scope";
import { HttpError } from "../../lib/http-error";
import type { AssistAction } from "../admin/assist-actions";
import { runAgent } from "../admin/assist-agent";
import type { ChatMessage } from "../admin/assist.service";
import { MODEL, NOT_SET, limit, provider, tidy } from "../admin/assist.service";
import type { Group } from "./access";
import type { Page } from "./roles";
import * as v from "./views.service";

/**
 * The assistant inside the Management portal. Its tools read the same group totals the pages show (the group comes from
 * the signed-in account, never from the question), carry no student names, health or identity data, and change nothing.
 */
const trim = (x: unknown, max = 9000) => { const t = JSON.stringify(x); return t.length > max ? t.slice(0, max) + "…[cut]" : t; };

const TOOLS = [
  { name: "group_overview", description: "Students, attendance today, fees collected and outstanding, staff, surplus, monthly fees and attendance, and what needs attention, for the whole group.", parameters: { type: "object", properties: {} } },
  { name: "branch_comparison", description: "Every school side by side: students, capacity, attendance, staff, fees, exam average and pass rate, transport, hostel, applications and payroll.", parameters: { type: "object", properties: {} } },
  { name: "institutions", description: "Each institution of the group with branches, legal entity, head, students, staff, collection, admissions, satisfaction and alerts.", parameters: { type: "object", properties: {} } },
  { name: "group_finance", description: "Income, spending and surplus by legal entity and institution.", parameters: { type: "object", properties: {} } },
  { name: "portal_guide", description: "Every page of the Management portal with its address. Call it to explain where something is or to find an address for open_page_link.", parameters: { type: "object", properties: {} } },
  { name: "open_page_link", description: "Offer a button that opens a Management portal page, using an address from portal_guide.", parameters: { type: "object", properties: { href: { type: "string" }, label: { type: "string" }, go: { type: "boolean", description: "true when the person asked to open the page" } }, required: ["href"] } },
] as const;

/** Only the portal's own pages can be offered as a link. */
export const portalLink = (href: string, guide: string) => /^\/management(\/[a-z0-9-]+){0,2}(\?[a-z0-9=&_-]*)?$/i.test(href) && (guide.includes(`(${href.split("?")[0]})`) || href.split("?")[0] === "/management");

/** The page each tool's figures belong to: a role without that page gets no answer from the tool. */
const PAGE_OF: Record<string, Page> = { group_overview: "dashboard/group-dashboard", branch_comparison: "dashboard/group-dashboard", institutions: "education-group/group-overview", group_finance: "education-group/group-finance" };

async function runTool(group: Group, name: string, input: Record<string, unknown>, actions: AssistAction[], guide: string): Promise<string> {
  try {
    if (PAGE_OF[name] && !group.pages.includes(PAGE_OF[name])) return "This person's role cannot see that. Say so in one line.";
    if (name === "group_overview") return trim(await v.overview(group));
    if (name === "branch_comparison") return trim(await v.comparison(group));
    if (name === "institutions") { const d = await v.groupView(group); return trim({ ...d, institutions: d.institutions.map(({ sites: _sites, branches, ...i }) => ({ ...i, branches: branches.map((b) => b.label) })) }); }
    if (name === "group_finance") { const d = await v.groupFinance(group); return trim({ tiles: d.tiles, entities: d.entities, institutions: d.institutions }); }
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

export async function managementChat(messages: ChatMessage[], page: string | undefined, guide: string, group: Group, me: string): Promise<{ reply: string; actions: AssistAction[] }> {
  const which = provider();
  if (!which) throw new HttpError(503, NOT_SET);
  await limit(me);
  const system = [
    `You are MCA Assist, the assistant inside the School Management portal of ${group.name}, on the My Class Assist school ERP. You are talking to the group's ${group.title}.`,
    "You have read-only tools for this education group's totals. For ANY question about students, attendance, fees, staff, finance, admissions or alerts, call the tools and answer from what they return. Never guess or invent a number, name or date.",
    "When someone asks to open or go to a page (in English, Hindi or Telugu), call portal_guide if you need the address, then open_page_link with go=true, and confirm in one short line. Do not say a page is open unless you called the tool.",
    "Answer directly and briefly in plain language. Write **bold** around page names and menu paths, joined with arrows. Use short lines or simple lists; never markdown tables, pipes or headings, and never write HTML. Reply in the language the person wrote or spoke in (English, Hindi or Telugu); keep page names in English. Never show ids or UUIDs. Dates like 12 Oct 2026.",
    page ? `The person is currently on: ${page}` : "",
    scopeRule("Management portal", "this education group's totals across its member schools and how to use the portal", "individual students, families or staff members, health or counselling records, identity or bank details, schools outside this group or the platform"),
  ].filter(Boolean).join("\n\n");
  try {
    const out = await runAgent({ provider: which, model: MODEL(), system, messages: messages.slice(-12), user: { permissions: [] }, tools: TOOLS as never, run: (n, i, ac) => runTool(group, n, i, ac, guide) });
    return { reply: tidy(out.text) || "I could not come up with an answer. Try asking in another way.", actions: out.actions };
  } catch (err) {
    const status = (err as { status?: number }).status;
    console.error("Management assistant failed:", status, err instanceof Error ? err.message.slice(0, 300) : err);
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, status === 401 || status === 403 ? "The AI assistant's key was rejected. Ask the platform team to check the key on the server." : status === 429 ? "The AI assistant is busy right now. Try again in a minute." : "The AI assistant could not answer right now. Try again in a moment.");
  }
}
