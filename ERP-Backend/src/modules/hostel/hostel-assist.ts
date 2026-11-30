import { supabaseAdmin } from "../../../db/client";
import { scopeRule } from "../../lib/assist-scope";
import { HttpError } from "../../lib/http-error";
import type { AssistAction } from "../admin/assist-actions";
import { runAgent } from "../admin/assist-agent";
import type { ChatMessage } from "../admin/assist.service";
import { MODEL, NOT_SET, limit, provider, tidy } from "../admin/assist.service";
import * as s from "./hostel.service";
import { bedList, hostelCards } from "./rooms.service";
import { complaints } from "./complaints.service";

/**
 * The assistant inside the Hostel portal. Its tools read the school's hostels, beds and complaints (the school and the
 * person come from the signed-in account, never from the question), carry no phone numbers and no health information,
 * and change nothing.
 */
const trim = (v: unknown, max = 9000) => { const t = JSON.stringify(v); return t.length > max ? t.slice(0, max) + "…[cut]" : t; };

const TOOLS = [
  { name: "hostel_today", description: "The hostels today: residents, away, free beds, applications, open and overdue complaints, occupancy and tonight's dinner count.", parameters: { type: "object", properties: {} } },
  { name: "hostels", description: "Each hostel with rooms, beds, occupied and free, wardens' names, and the room types with yearly fees and mess charges.", parameters: { type: "object", properties: {} } },
  { name: "beds", description: "Beds with their status and resident. Optional search by bed, hostel, resident or status (Vacant, Occupied, Blocked).", parameters: { type: "object", properties: { search: { type: "string" } } } },
  { name: "hostel_complaints", description: "Hostel complaints with category, bed, who it is assigned to, status and whether overdue.", parameters: { type: "object", properties: {} } },
  { name: "my_notifications", description: "What needs the warden's attention now.", parameters: { type: "object", properties: {} } },
  { name: "portal_guide", description: "Every page of the Hostel portal with its address. Call it to explain where something is or to find an address for open_page_link.", parameters: { type: "object", properties: {} } },
  { name: "open_page_link", description: "Offer a button that opens a Hostel portal page, using an address from portal_guide.", parameters: { type: "object", properties: { href: { type: "string" }, label: { type: "string" }, go: { type: "boolean", description: "true when the person asked to open the page" } }, required: ["href"] } },
] as const;

/** Only the portal's own pages can be offered as a link. */
export const portalLink = (href: string, guide: string) => /^\/hostel(\/[a-z0-9-]+){0,2}(\?[a-z0-9=&_-]*)?$/i.test(href) && (guide.includes(`(${href.split("?")[0]})`) || href.split("?")[0] === "/hostel");

async function runTool(inst: string, me: string, name: string, input: Record<string, unknown>, actions: AssistAction[], guide: string): Promise<string> {
  try {
    const q = String(input.search ?? "").toLowerCase();
    if (name === "hostel_today") { const d = await s.dashboard(inst, []); return trim(d); }
    if (name === "hostels") { const h = await hostelCards(inst); return trim({ ...h, items: h.items.map((x) => ({ ...x, warden: x.warden.name, night_warden: x.night_warden.name })) }); }
    if (name === "beds") { const items = (await bedList(inst)).items.filter((b) => !q || `${b.label} ${b.hostel} ${b.student} ${b.status}`.toLowerCase().includes(q)); return trim({ matches: items.length, beds: items.slice(0, 80).map((b) => ({ bed: b.label, hostel: b.hostel, type: b.type, status: b.status, resident: b.student, class: b.class_name })) }); }
    if (name === "hostel_complaints") { const c = await complaints(inst); return trim({ counts: c.counts, items: c.items.slice(0, 60).map((x) => ({ code: x.code, issue: x.issue, category: x.category, bed: x.bed, resident: x.student, assigned_to: x.assigned_to, status: x.status, overdue: x.overdue, urgent: x.urgent })) }); }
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

export async function hostelChat(messages: ChatMessage[], page: string | undefined, guide: string, inst: string, me: string, roleLabel: string): Promise<{ reply: string; actions: AssistAction[] }> {
  const which = provider();
  if (!which) throw new HttpError(503, NOT_SET);
  await limit(me);
  const { data } = await supabaseAdmin.from("institutions").select("name").eq("id", inst).maybeSingle();
  const school = (data as { name: string } | null)?.name ?? "the school";
  const system = [
    `You are MCA Assist, the assistant inside the Hostel portal of ${school}, on the My Class Assist school ERP. You are talking to ${roleLabel || "the hostel warden"}. You know this portal and the school's hostels, beds, mess and complaints.`,
    "You have read-only tools for this school's hostel records. For ANY question about hostels, rooms, beds, residents, the mess, complaints or notifications, call the tools and answer from what they return. Never guess or invent a number, name or date.",
    "When someone asks to open or go to a page (in English, Hindi or Telugu), call portal_guide if you need the address, then open_page_link with go=true, and confirm in one short line. Do not say a page is open unless you called the tool. When someone asks how to find a page, answer in one line with the bold path and call open_page_link.",
    "Answer directly and briefly in plain language. Write **bold** around page names and menu paths, joined with arrows. Use short lines or simple lists; never markdown tables, pipes or headings, and never write HTML. Reply in the language the person wrote or spoke in (English, Hindi or Telugu); keep page names in English. Never show ids or UUIDs. Dates like 12 Oct 2026.",
    page ? `The person is currently on: ${page}` : "",
    scopeRule("Hostel portal", "this school's hostels, rooms, beds, residents, outings, mess, hostel complaints and how to use the portal", "student marks, health records, fees other than hostel and mess charges, payroll or salaries, admission decisions, the platform or other schools"),
  ].filter(Boolean).join("\n\n");
  try {
    const out = await runAgent({ provider: which, model: MODEL(), system, messages: messages.slice(-12), user: { permissions: [] }, tools: TOOLS as never, run: (n, i, ac) => runTool(inst, me, n, i, ac, guide) });
    return { reply: tidy(out.text) || "I could not come up with an answer. Try asking in another way.", actions: out.actions };
  } catch (err) {
    const status = (err as { status?: number }).status;
    console.error("Hostel assistant failed:", status, err instanceof Error ? err.message.slice(0, 300) : err);
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, status === 401 || status === 403 ? "The AI assistant's key was rejected. Ask the platform team to check the key on the server." : status === 429 ? "The AI assistant is busy right now. Try again in a minute." : "The AI assistant could not answer right now. Try again in a moment.");
  }
}
