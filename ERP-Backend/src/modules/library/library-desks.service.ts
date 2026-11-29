import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import * as lib from "../school/lib.service";
import * as lb2 from "../school/lib2.service";
import { all, books, copyRows, today } from "./library-data";

/** The Library portal's desks: members, issue, return, fines, rules and reports. */
const uid = z.string().uuid("Invalid id.");
const one = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? v[0] ?? null : v ?? null);
const addDays = (d: string, n: number) => new Date(Date.parse(d + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
type Loan = Awaited<ReturnType<typeof lb2.issues>>["items"][number];
const isOut = (l: { status: string }) => l.status === "Issued" || l.status === "Overdue";
type Member = Awaited<ReturnType<typeof lb2.members>>["items"][number];

// ═════════════ members ═════════════
/** Every enrolled student and staff member is a library member: whoever has no card yet is given one. */
export async function members(inst: string, kind: unknown) {
  const k = z.enum(["Student", "Staff"]).parse(kind);
  let list = await lb2.members(inst, k);
  if (list.people.length) { await lb2.enrolAll(inst, k); list = await lb2.members(inst, k); }
  const set = await lb2.settings(inst);
  return { rules: borrowRules(set), items: list.items.map((m) => ({ ...m, days: m.type === "Staff" ? set.days_staff : set.days_student })).sort((a, b) => b.overdue - a.overdue || b.out - a.out || a.name.localeCompare(b.name)) };
}
type Settings = Awaited<ReturnType<typeof lb2.settings>>;
export const borrowRules = (s: Pick<Settings, "lim_low" | "lim_high" | "lim_staff" | "days_student" | "days_staff">) => ({
  students: s.lim_low === s.lim_high ? String(s.lim_high) : `${Math.min(s.lim_low, s.lim_high)} to ${Math.max(s.lim_low, s.lim_high)}`, staff: s.lim_staff, days_student: s.days_student, days_staff: s.days_staff,
});
async function everyMember(inst: string): Promise<Member[]> { const [a, b] = await Promise.all([lb2.members(inst, "Student"), lb2.members(inst, "Staff")]); return [...a.items, ...b.items]; }
/** One member with what they hold, what they owe and why they can't borrow, if they can't. */
async function detail(inst: string, m: Member) {
  const [loans, fines, set] = await Promise.all([lb2.issues(inst), lb2.fines(inst), lb2.settings(inst)]);
  const mine = loans.items.filter((l) => l.member_id === m.id);
  const stop = m.status === "Blocked" ? "This member is blocked." : m.valid_until < today() ? "This membership has expired." : m.out >= m.allowed ? `Already has ${m.out} of ${m.allowed} books.` : lb2.blockedByFines(m.fines_due, set) ? `Unpaid fines of ₹${m.fines_due.toLocaleString("en-IN")}. Collect them first.` : "";
  return {
    ...m, days: m.type === "Staff" ? set.days_staff : set.days_student, blocked_reason: stop,
    loans: mine.filter(isOut).map((l) => ({ id: l.id, acc_no: l.acc_no, book: l.book, issued_on: l.issued_on, due_on: l.due_on, status: l.status })),
    fines: fines.items.filter((f) => f.member_id === m.id && f.status === "Unpaid").map((f) => ({ id: f.id, code: f.code, reason: f.reason, book: f.book, amount: f.amount })),
  };
}
export async function member(inst: string, id: string) {
  const m = (await everyMember(inst)).find((x) => x.id === uid.parse(id)); if (!m) throw new HttpError(404, "Member not found.");
  return detail(inst, m);
}
/** The issue desk's first step: a scanned card number, or part of a name. */
export function matchMembers<M extends { code: string; name: string }>(list: M[], raw: string): M[] {
  const q = raw.trim().toLowerCase(); if (q.length < 2) return [];
  const card = list.filter((m) => m.code.toLowerCase() === q || m.code.toLowerCase().replace(/-/g, "") === q.replace(/-/g, ""));
  return card.length ? card : list.filter((m) => m.name.toLowerCase().includes(q));
}
export async function findMember(inst: string, raw: unknown) {
  const found = matchMembers(await everyMember(inst), String(raw ?? "").slice(0, 80));
  return { member: found.length === 1 ? await detail(inst, found[0]!) : null, matches: found.length > 1 ? found.slice(0, 12).map((m) => ({ id: m.id, name: m.name, group: m.group, code: m.code })) : [] };
}
/** A few real names to try at the desk: borrowers first, one of them staff. */
export async function deskExamples(inst: string) {
  const [people, loans] = await Promise.all([everyMember(inst), lb2.issues(inst, "out")]);
  const borrowing = people.filter((m) => m.out > 0);
  const pick = [...borrowing.filter((m) => m.type === "Student"), ...people.filter((m) => m.type === "Student" && !m.out)].slice(0, 2);
  const staff = borrowing.find((m) => m.type === "Staff") ?? people.find((m) => m.type === "Staff");
  return { date: today(), members: [...pick, ...(staff ? [staff] : [])].map((m) => ({ id: m.id, name: m.name })), books: loans.items.slice(0, 3).map((l) => ({ acc_no: l.acc_no, title: l.book })) };
}

// ═════════════ scan a copy: look up and return desk ═════════════
/** A scanned barcode (BG10004) or a typed accession number. */
export const accessionOf = (raw: string) => raw.trim().replace(/^bg/i, "").slice(0, 12);
export async function lookup(inst: string, raw: unknown) {
  const acc = accessionOf(String(raw ?? "")); if (!acc) throw new HttpError(400, "Scan a barcode or type an accession number.");
  const copy = check(await supabaseAdmin.from("lib_copies").select("id, book_id, accession_no, barcode, shelf, call_no, status").eq("institution_id", inst).eq("accession_no", acc).maybeSingle()) as { id: string; book_id: string; accession_no: string; barcode: string; shelf: string; call_no: string; status: string } | null;
  if (!copy) throw new HttpError(404, "No copy has that accession number.");
  const [bk, loans, set] = await Promise.all([books(inst), lb2.issues(inst), lb2.settings(inst)]);
  const book = bk.find((b) => b.id === copy.book_id);
  const mine = loans.items.filter((l) => l.acc_no === copy.accession_no);
  const out = mine.find(isOut) ?? null;
  const price = book?.price ?? 0;
  const late = out ? lb2.lateFine(out.due_on, today(), out.kind === "Staff" ? set.late_staff : set.late_student, price, set.max_fine) : { days: 0, amount: 0 };
  return {
    copy: { id: copy.id, accession_no: copy.accession_no, barcode: copy.barcode, shelf: copy.shelf, call_no: copy.call_no, status: copy.status },
    book: { title: book?.title ?? "", author: book?.author ?? "", publisher: book?.publisher ?? "", category: book?.category ?? "", price },
    loan: out ? { id: out.id, member: out.member, group: out.group, code: out.code, issued_on: out.issued_on, due_on: out.due_on, status: out.status, days_late: late.days, rate: out.kind === "Staff" ? set.late_staff : set.late_student, fine: late.amount, damage_fine: lb2.damageFine(price, set.damaged_pct), lost_fine: price + (set.lost_rule.includes("₹50") ? 50 : 0) } : null,
    damaged_pct: set.damaged_pct, lost_rule: set.lost_rule,
    history: mine.filter((l) => !isOut(l)).slice(0, 5).map((l) => ({ id: l.id, member: l.member, issued_on: l.issued_on, returned_on: l.returned_on, status: l.status })),
  };
}

// ═════════════ loans ═════════════
/** Out and not yet due is "Due soon" within the reminder window (two days when none is set). */
export const loanState = (due: string, on: string, soon: number) => (due < on ? "Overdue" : due <= addDays(on, soon) ? "Due soon" : "On loan");
export async function onLoan(inst: string) {
  const [loans, set] = await Promise.all([lb2.issues(inst, "out"), lb2.settings(inst)]); const on = today();
  return { items: loans.items.map((l) => ({ ...l, status: loanState(l.due_on, on, set.remind_days || 2) })).sort((a, b) => a.due_on.localeCompare(b.due_on)) };
}
export async function returns(inst: string) {
  const loans = await lb2.issues(inst);
  return { items: loans.items.filter((l) => l.status === "Returned" && l.returned_on).map((l) => ({ ...l, days_late: lb2.lateFine(l.due_on, l.returned_on!, 0, 0, "No limit").days })).sort((a, b) => b.returned_on!.localeCompare(a.returned_on!)) };
}

interface Contact { name: string; phone: string }
/** One parent for each student, the father where there is one. */
export async function parentsOf(inst: string, studentIds: string[]) {
  type Link = { student_id: string; guardian_id: string; relation: string; guardians: { full_name: string; phone: string | null } | { full_name: string; phone: string | null }[] | null };
  const links: Link[] = [];
  for (let a = 0; a < studentIds.length; a += 200) links.push(...(check(await supabaseAdmin.from("student_guardians").select("student_id, guardian_id, relation, guardians:guardian_id!inner(institution_id, full_name, phone)").eq("guardians.institution_id", inst).in("student_id", studentIds.slice(a, a + 200))) as unknown as Link[]));
  const out = new Map<string, Contact & { guardian_id: string }>();
  for (const s of studentIds) {
    const kin = links.filter((x) => x.student_id === s); const p = kin.find((x) => x.relation === "Father") ?? kin[0];
    if (p) out.set(s, { guardian_id: p.guardian_id, name: one(p.guardians)?.full_name ?? "", phone: one(p.guardians)?.phone ?? "" });
  }
  return out;
}

// ═════════════ fines ═════════════
/** The receipt of fine LF-4047 is LR-4047. */
export const receiptNo = (code: string) => code.replace(/^LF/, "LR");
export async function fines(inst: string, me: string) {
  const [f, set, loans, bk] = await Promise.all([lb2.fines(inst), lb2.settings(inst), lb2.issues(inst, "overdue"), books(inst)]);
  const ids = [...new Set([me, ...f.items.map((x) => x.settled_by ?? "").filter(Boolean)])];
  const who = check(await supabaseAdmin.from("user_profiles").select("id, first_name, last_name, designation").eq("institution_id", inst).in("id", ids)) as { id: string; first_name: string; last_name: string; designation: string | null }[];
  const staff = new Map(who.map((w) => [w.id, { name: `${w.first_name} ${w.last_name}`.replace(/ -$/, "").trim(), role: w.designation || "Librarian" }]));
  const on = today(); const price = new Map(bk.map((b) => [b.id, b.price]));
  const unpaid = f.items.filter((x) => x.status === "Unpaid");
  const month = f.items.filter((x) => x.status === "Paid" && (x.settled_on ?? "").startsWith(on.slice(0, 7)));
  const total = (list: { amount: number }[]) => list.reduce((n, x) => n + x.amount, 0);
  return {
    date: on,
    due_total: total(unpaid), due_members: new Set(unpaid.map((x) => x.member_id)).size, collected_month: total(month),
    building: loans.items.reduce((n, l) => n + lb2.lateFine(l.due_on, on, l.kind === "Staff" ? set.late_staff : set.late_student, price.get(l.book_id) ?? 0, set.max_fine).amount, 0),
    rate_student: set.late_student, rate_staff: set.late_staff,
    due: unpaid.map((x) => ({ ...x })),
    settled: f.items.filter((x) => x.status !== "Unpaid").map((x) => ({ ...x, receipt_no: receiptNo(x.code), received_by: staff.get(x.settled_by ?? "") ?? null })).sort((a, b) => (b.settled_on ?? b.fined_on).localeCompare(a.settled_on ?? a.fined_on)),
    me: staff.get(me) ?? null,
  };
}

// ═════════════ rules ═════════════
export async function rules(inst: string) {
  const s = await lb2.settings(inst);
  return {
    late_student: s.late_student, late_staff: s.late_staff, days_student: s.days_student, days_staff: s.days_staff,
    lim_student: s.lim_high, lim_staff: s.lim_staff, split_limit: s.lim_low !== s.lim_high ? s.lim_low : null,
    fine_limit: s.block_unpaid ? s.fine_limit ?? 0 : null,
    table: ruleTable(s),
  };
}
export function ruleTable(s: Pick<Settings, "max_fine" | "renewals" | "renew_days" | "damaged_pct" | "lost_rule" | "ref_rule">) {
  const times = s.renewals === 0 ? "Not allowed" : `${s.renewals === 1 ? "Once" : `${s.renewals} times`}, ${s.renew_days ? `for ${s.renew_days} more day${s.renew_days === 1 ? "" : "s"}` : "for one more loan period"}, only before the due date`;
  return [
    ["Late return", `Per day after the due date${s.max_fine === "No limit" ? "" : ", up to the book's price"}`], ["Renewal", times],
    ["Damaged book", s.damaged_pct ? `${s.damaged_pct}% of the book's price` : "No charge"], ["Lost book", s.lost_rule.includes("₹50") ? "Book price + ₹50 processing" : "Book price"],
    ["Reference books", s.ref_rule === "Can be issued" ? "Reference books can be issued" : "Dictionaries and atlases are read in the library, not issued"],
  ].map(([rule, applies]) => ({ rule: rule!, applies: applies! }));
}
const n = (min: number, max: number) => z.number().int().min(min).max(max);
/** The desk changes the amounts, periods and limits; the rest of the rules stay as the School Admin set them. */
export async function saveRules(inst: string, input: unknown) {
  const i = z.object({ late_student: n(0, 1000), late_staff: n(0, 1000), days_student: n(1, 365), days_staff: n(1, 365), lim_student: n(0, 50).optional(), lim_staff: n(0, 50), fine_limit: n(0, 100000).nullable() }).strict().parse(input);
  const cur = await lb2.settings(inst);
  const { options, ...keep } = cur; void options;
  const { lim_student, fine_limit, ...rest } = i;
  await lb2.saveSettings(inst, {
    ...keep, ...rest,
    // an unchanged single limit leaves different limits for junior and senior classes as they are
    ...(lim_student !== undefined && lim_student !== cur.lim_high ? { lim_low: lim_student, lim_high: lim_student } : {}),
    block_unpaid: fine_limit !== null, fine_limit,
  });
  return rules(inst);
}

// ═════════════ reports ═════════════
/** Issues in each of the last `count` months, oldest first. */
export function byMonth(dates: string[], on: string, count = 5) {
  const first = new Date(on.slice(0, 7) + "-01T00:00:00Z");
  return Array.from({ length: count }, (_, k) => { const d = new Date(first); d.setUTCMonth(d.getUTCMonth() - (count - 1 - k)); const key = d.toISOString().slice(0, 7); return { month: key, label: d.toLocaleDateString("en-IN", { month: "short", timeZone: "UTC" }), issued: dates.filter((x) => x.startsWith(key)).length, partial: key === on.slice(0, 7) }; });
}
export async function circulation(inst: string) {
  const on = today(); const loans = await lb2.issues(inst);
  const year = loans.items.filter((l) => l.issued_on.startsWith(on.slice(0, 4)));
  const count = new Map<string, number>(); for (const l of year) count.set(l.book, (count.get(l.book) ?? 0) + 1);
  return { year: on.slice(0, 4), months: byMonth(loans.items.map((l) => l.issued_on), on), top: [...count].map(([title, times]) => ({ title, times })).sort((a, b) => b.times - a.times || a.title.localeCompare(b.title)).slice(0, 8) };
}
type StockBook = { id: string; category: string; copies: number; available: number; price: number };
/** Copies by condition for each category. Copies counted on a book but never given an accession number count as on the shelf or out. */
export function stockRows(bk: StockBook[], cp: { book_id: string; status: string }[]) {
  const rows = new Map<string, { category: string; titles: number; copies: number; available: number; issued: number; reference: number; damaged: number; lost: number; value: number }>();
  for (const b of bk) {
    const key = b.category.trim() || "Not categorised";
    const r = rows.get(key) ?? { category: key, titles: 0, copies: 0, available: 0, issued: 0, reference: 0, damaged: 0, lost: 0, value: 0 };
    const mine = cp.filter((c) => c.book_id === b.id); const has = (s: string) => mine.filter((c) => c.status === s).length;
    const lost = has("Lost"); const held = mine.length - lost;
    const unnumbered = Math.max(0, b.copies - held); const shelf = Math.max(0, Math.min(unnumbered, b.available - has("Available")));
    r.titles++; r.available += has("Available") + shelf; r.issued += has("Issued") + (unnumbered - shelf); r.reference += has("Reference only"); r.damaged += has("Damaged"); r.lost += lost;
    r.copies += held + unnumbered + lost; r.value += b.price * (held + unnumbered);
    rows.set(key, r);
  }
  return [...rows.values()];
}
export async function stock(inst: string) {
  const [bk, cp, cats] = await Promise.all([books(inst), copyRows(inst), all<{ name: string; code?: string }>("lib_categories", (await lib.ready128()) ? "name, code" : "name", inst)]);
  const order = new Map(cats.map((c) => [c.name.trim().toLowerCase(), c.code || c.name]));
  return { items: stockRows(bk, cp).sort((a, b) => (order.get(a.category.toLowerCase()) ?? `~${a.category}`).localeCompare(order.get(b.category.toLowerCase()) ?? `~${b.category}`)) };
}
export type { Loan };
