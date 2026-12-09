import type { AssistAction } from "./assist-actions";

/**
 * What every portal's assistant shares: the accuracy rules added to its instructions, and what is done to its answer
 * afterwards (page names become links, and suggested next questions become buttons).
 */
export function accuracyRules(now = new Date()): string {
  const today = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(now);
  return [
    `Today is ${today} (India time). Work out "today", "this week", "this month" and "overdue" from this date.`,
    "ACCURACY: when asked which, who, how many or how much, look it up with a tool and give the answer itself; naming a page is extra, never a replacement for the answer. Take every number, name, date and amount from a tool result of THIS question. Earlier answers in the chat may be out of date, so look again. Never estimate or fill a gap from general knowledge. Before answering, re-check any total, difference or percentage you worked out. If a result was cut short or shows only some of the rows, say how many you are showing out of how many. If there is no record, say there is none. Never ask permission to look something up: just look. Ask one short question back only when the request really could mean two different things.",
    "LAYOUT: give the direct answer first, in one line. Put **bold** around the few words that matter most (figures, names, status words like **overdue** or **pending**), never around whole sentences. Write each detail as \"- Name: value\" where it fits. Then, only if useful, up to 8 short lines starting with \"- \". When a page of the portal shows the details or does the action, name it in bold exactly as in the page list, like **Module → Page**, so it can be turned into a link.",
    "Finish with one last line, exactly in this form: NEXT: question one | question two | question three. These are two or three short questions the person might ask you next, written in their own voice and language (like \"Who is overdue?\", never \"Would you like...\"), and only ones your tools can answer.",
  ].join("\n");
}

/** Takes the "NEXT: a | b" line off the answer. */
export function splitFollowUps(text: string): { text: string; next: string[] } {
  // the line is normally on its own, but the model sometimes puts it at the end of a sentence
  const at = text.search(/[ \t*_]*\bNEXT[ \t*_]*:/i);
  if (at < 0) return { text, next: [] };
  const m = { index: at, 1: text.slice(at).replace(/^[ \t*_]*NEXT[ \t*_]*:/i, "").split("\n")[0] };
  const next = m[1].split("|").map((q) => q.replace(/[*_`<>"“”]/g, "").trim()).filter((q) => q.length > 2 && q.length <= 90).slice(0, 3);
  return { text: text.slice(0, m.index).trim(), next };
}

interface Page { path: string[]; href: string }

/** Reads a portal's page list (module on its own line, its pages indented under it, each with its address). */
export function pagesOf(guide: string): Page[] {
  const pages: Page[] = [];
  let module = "";
  for (const line of guide.split("\n")) {
    if (!line.trim()) continue;
    const entry = /^\s*(?:- )?(.+?) \((\/[a-z0-9/_?=&-]+)\)(?::\s*(.*))?$/i.exec(line);
    if (!/^\s/.test(line)) {
      module = line.replace(/\s*\(.*$/, "").trim();
      continue;
    }
    if (!entry) continue;
    const [, section, href, tabs] = entry;
    pages.push({ path: [module, section.trim()], href });
    for (const t of (tabs ?? "").matchAll(/\s*([^;[\]]+?)\s*\[\?tab=([a-z0-9_-]+)\]/gi)) pages.push({ path: [module, section.trim(), t[1].trim()], href: `${href}?tab=${t[2]}` });
  }
  return pages;
}

const norm = (s: string) => s.toLowerCase().replace(/&/g, "and").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** The address of "Module → Page", or of a page name that only one page has. Anything unsure gets no link. */
export function findPage(name: string, pages: Page[]): string | null {
  const parts = name.split(/→|›|->|>/).map(norm).filter(Boolean);
  if (!parts.length) return null;
  const endsWith = (p: Page) => parts.length <= p.path.length && parts.every((x, i) => norm(p.path[p.path.length - parts.length + i]) === x);
  const hits = pages.filter(endsWith);
  const addresses = [...new Set(hits.map((h) => h.href))];
  if (addresses.length === 1) return addresses[0];
  // a module named on its own opens its first page
  if (!hits.length && parts.length === 1) return pages.find((p) => norm(p.path[0]) === parts[0])?.href ?? null;
  // the same name as a page and as a tab under it: the page itself
  const shallow = hits.filter((h) => h.path.length === Math.min(...hits.map((x) => x.path.length)));
  return shallow.length === 1 ? shallow[0].href : null;
}

/** Adds a link for each page the answer names in bold. The label is the bold text, so the chat can make it clickable. */
export function linkPages(text: string, guide: string, actions: AssistAction[]): void {
  const pages = pagesOf(guide);
  if (!pages.length) return;
  let added = 0;
  for (const m of text.matchAll(/\*\*([^*\n]{3,80})\*\*/g)) {
    if (added >= 4) break;
    const href = findPage(m[1], pages);
    if (!href) continue;
    const path = (h: string) => h.split("?")[0];
    const already = actions.find((x) => x.kind === "link" && path(x.href) === path(href));
    if (already) continue;
    actions.push({ kind: "link", label: m[1].trim(), href });
    added++;
  }
}
