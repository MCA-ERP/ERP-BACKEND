import { supabaseAdmin } from "../../../db/client";
import { scopeRule } from "../../lib/assist-scope";
import { HttpError } from "../../lib/http-error";
import type { AssistAction } from "../admin/assist-actions";
import { runAgent } from "../admin/assist-agent";
import type { ChatMessage } from "../admin/assist.service";
import { MODEL, NOT_SET, limit, provider, tidy } from "../admin/assist.service";
import { emergencyContacts } from "../school/campus.service";
import { alerts } from "./gate-emergency.service";
import { gateLog, headCount } from "./gate-movement.service";
import { gateToday } from "../school/gate-shared";
import * as g from "./gate.service";
import { expectedToday, inCampus, watchList } from "./gate-visitors.service";
import { passes, pickupRequests, stillShown } from "./gate-passes.service";

/**
 * The assistant inside the Visitor & Security portal. Its tools read the school's visitors, gate passes, movement and
 * emergency records (the school and the person come from the signed-in account, never from the question), carry no
 * visitor or parent phone numbers and no ID digits, and change nothing.
 */
const trim = (v: unknown, max = 9000) => { const s = JSON.stringify(v); return s.length > max ? s.slice(0, max) + "…[cut]" : s; };

const none = { type: "object", properties: {} };
const TOOLS = [
  { name: "gate_today", description: "The gate today: visitors inside and overstaying, visitors expected, passes waiting, students who left early and people on campus.", parameters: none },
  { name: "visitors_inside", description: "Visitors inside now (badge, name, purpose, who they meet, time in) and who is expected today.", parameters: none },
  { name: "gate_passes", description: "Today's and open student, staff and material gate passes, and pickup requests from parents.", parameters: none },
  { name: "movement_today", description: "The head count on campus now and everything that went in or out of the gate today.", parameters: none },
  { name: "emergency", description: "Emergency contact numbers, alerts and drills, and the watch list.", parameters: none },
  { name: "my_notifications", description: "What needs the security desk's attention now.", parameters: none },
  { name: "portal_guide", description: "Every page of the Visitor & Security portal with its address. Call it to explain where something is or to find an address for open_page_link.", parameters: none },
  { name: "open_page_link", description: "Offer a button that opens a page of this portal, using an address from portal_guide.", parameters: { type: "object", properties: { href: { type: "string" }, label: { type: "string" }, go: { type: "boolean", description: "true when the person asked to open the page" } }, required: ["href"] } },
] as const;

/** An address of this portal that the page list sent with the question actually names. */
export function portalLink(href: string, guide: string): boolean {
  const path = href.split("?")[0];
  return /^\/gate(\/[a-z0-9-]+){0,2}(\?[a-z0-9=&_-]*)?$/i.test(href) && (path === "/gate" || guide.includes(`(${path})`));
}

async function runTool(inst: string, me: string, name: string, input: Record<string, unknown>, actions: AssistAction[], guide: string): Promise<string> {
  try {
    if (name === "gate_today") {
      const d = await g.dashboard(inst);
      return trim({ date: d.date, visitors_inside: d.inside, overstaying: d.overstaying, visitors_today: d.today, expected: d.expected, passes_waiting: d.waiting, students_left_early: d.left_early, on_campus: d.on_campus });
    }
    if (name === "visitors_inside") {
      const [inside, expected] = await Promise.all([inCampus(inst), expectedToday(inst)]);
      return trim({ inside: inside.items.map((v) => ({ badge: v.badge, name: v.name, purpose: v.purpose, meeting: v.meeting, in: v.in_time, date: v.visit_date, overstaying: v.overstaying })), expected: expected.map((e) => ({ name: e.name, time: e.time, purpose: e.purpose, meeting: e.meeting })) });
    }
    if (name === "gate_passes") {
      const [list, req] = await Promise.all([passes(inst, ["Student", "Staff", "Material"]), pickupRequests(inst)]);
      return trim({
        passes: list.filter((x) => stillShown(x, gateToday())).map((x) => ({ pass: x.code, for: x.for_kind, name: x.name, reason: x.reason, collector: x.picked_up_by, status: x.status, out: x.out_at, back_by: x.return_by })),
        pickup_requests: req.items.filter((x) => x.due).map((x) => ({ student: x.student, class: x.class_label, date: x.date, time: x.time, collector: x.collector })),
      });
    }
    if (name === "movement_today") {
      const [count, log] = await Promise.all([headCount(inst), gateLog(inst)]);
      return trim({ on_campus: { as_of: count.time, students: count.students, absent: count.absent, left_early: count.left_early, staff: count.staff, visitors: count.visitors, total: count.total }, log: log.items.map((l) => ({ time: l.time, movement: l.movement, who: l.who, details: l.details })) });
    }
    if (name === "emergency") {
      const [c, al, w] = await Promise.all([emergencyContacts(inst), alerts(inst), watchList(inst)]);
      return trim({ contacts: c.items.map((x) => ({ service: x.service, number: x.number, status: x.status })), alerts: al.items.slice(0, 20).map((x) => ({ type: x.atype, area: x.area, message: x.message, raised: x.raised_at, all_clear: x.cleared_at, drill: x.drill })), watch_list: w.items.map((x) => ({ name: x.name, reason: x.reason, status: x.status })) });
    }
    if (name === "my_notifications") return trim((await g.notifications(inst, me)).items.map((n) => ({ title: n.title, detail: n.note, unread: !n.read })));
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

export async function gateChat(messages: ChatMessage[], page: string | undefined, guide: string, inst: string, me: string, roleLabel: string): Promise<{ reply: string; actions: AssistAction[] }> {
  const which = provider();
  if (!which) throw new HttpError(503, NOT_SET);
  await limit(me);
  const { data } = await supabaseAdmin.from("institutions").select("name").eq("id", inst).maybeSingle();
  const school = (data as { name: string } | null)?.name ?? "the school";
  const system = [
    `You are MCA Assist, the assistant inside the Visitor & Security portal of ${school}, on the My Class Assist school ERP. You are talking to ${roleLabel || "the security desk"}. You know this portal and the school's visitors, gate passes, movement and emergency records.`,
    "You have read-only tools for this school's gate records. For ANY question about visitors, gate passes, pickup requests, vehicles at the gate, alerts, emergency numbers or notifications, call the tools and answer from what they return. Never guess or invent a number, name or date. You cannot approve a pass, check anyone in or out, or send a code.",
    "When someone asks to open or go to a page (in English, Hindi or Telugu), call portal_guide if you need the address, then open_page_link with go=true, and confirm in one short line. Do not say a page is open unless you called the tool. When someone asks how to find a page, answer in one line with the bold path and call open_page_link.",
    "Answer directly and briefly in plain language. Write **bold** around page names and menu paths, joined with arrows. Use short lines or simple lists; never markdown tables, pipes or headings, and never write HTML. Reply in the language the person wrote or spoke in (English, Hindi or Telugu); keep page names in English. Never show ids or UUIDs. Dates like 12 Oct 2026.",
    page ? `The person is currently on: ${page}` : "",
    scopeRule("Visitor & Security portal", "this school's visitors, gate passes, pickup requests, gate movement, alerts, emergency contacts and how to use the portal", "student marks, fees, payroll or salaries, admission decisions, health records, the platform or other schools"),
  ].filter(Boolean).join("\n\n");
  try {
    const out = await runAgent({ provider: which, model: MODEL(), system, messages: messages.slice(-12), user: { permissions: [] }, tools: TOOLS as never, run: (n, i, ac) => runTool(inst, me, n, i, ac, guide) });
    return { reply: tidy(out.text) || "I could not come up with an answer. Try asking in another way.", actions: out.actions };
  } catch (err) {
    const status = (err as { status?: number }).status;
    console.error("Gate assistant failed:", status, err instanceof Error ? err.message.slice(0, 300) : err);
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, status === 401 || status === 403 ? "The AI assistant's key was rejected. Ask the platform team to check the key on the server." : status === 429 ? "The AI assistant is busy right now. Try again in a minute." : "The AI assistant could not answer right now. Try again in a moment.");
  }
}
