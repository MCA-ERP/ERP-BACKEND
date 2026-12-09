import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { roster, rosterStudent } from "./student-mgmt.service";
import { directory } from "./hr.service";
import { feeSettings } from "./fees.service";
import { addFine as addFeeFine, mayWaive, settleFine as settleFeeFine } from "./fees2.service";
import { adjustBook, countChange, need128, ready128 } from "./lib.service";

/** Library circulation: members, issue, return, reservations, fines, settings. Plus inventory items. */
const uid = z.string().uuid();
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const addDays = (d: string, n: number) => new Date(Date.parse(d + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);
const one = <T>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? (v[0] ?? null) : (v ?? null));

// ═════════════ settings ═════════════
const OPT = { ref_rule: ["Read in library only", "Can be issued"], remind_days: [0, 1, 2, 3, 5], max_fine: ["Up to the book's price", "No limit"], lost_rule: ["Book price + ₹50 processing", "Book price only"] } as const;
const DEF = { lim_low: 1, lim_high: 2, lim_staff: 5, ref_rule: "Read in library only", days_student: 14, days_staff: 30, renewals: 2, remind_days: 2, late_student: 2, late_staff: 5, max_fine: "Up to the book's price", lost_rule: "Book price + ₹50 processing", block_unpaid: true, renew_days: null as number | null, fine_limit: null as number | null, damaged_pct: 50 };
const BASE_COLS = "lim_low, lim_high, lim_staff, ref_rule, days_student, days_staff, renewals, remind_days, late_student, late_staff, max_fine, lost_rule, block_unpaid";
/** What the issue, return and fine desks record arrived with migration 129; until then the older screens still work. */
export const NEEDS_129 = "This needs a database update (migration 129) that has not been applied yet.";
let desks = false;
export async function ready129() { if (!desks) desks = !(await supabaseAdmin.from("lib_settings").select("damaged_pct").limit(1)).error; return desks; }
export async function settings(inst: string) { const r = check(await supabaseAdmin.from("lib_settings").select(BASE_COLS + ((await ready129()) ? ", renew_days, fine_limit, damaged_pct" : "")).eq("institution_id", inst).maybeSingle()) as unknown as Partial<typeof DEF> | null; return { options: OPT, ...DEF, ...(r ?? {}) }; }
export async function saveSettings(inst: string, input: unknown) {
  const n = (max: number) => z.number().int().min(0).max(max);
  const i = z.object({ lim_low: n(50), lim_high: n(50), lim_staff: n(50), ref_rule: z.enum(OPT.ref_rule), days_student: z.number().int().min(1).max(365), days_staff: z.number().int().min(1).max(365), renewals: n(10), remind_days: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(5)]), late_student: n(1000), late_staff: n(1000), max_fine: z.enum(OPT.max_fine), lost_rule: z.enum(OPT.lost_rule), block_unpaid: z.boolean(), renew_days: z.number().int().min(1).max(365).nullable().optional(), fine_limit: n(100000).nullable().optional(), damaged_pct: n(100).optional() }).strict().parse(input);
  const { renew_days, fine_limit, damaged_pct, ...base } = i;
  const more = await ready129();
  if (!more && (renew_days != null || fine_limit != null || (damaged_pct ?? DEF.damaged_pct) !== DEF.damaged_pct)) throw new HttpError(409, NEEDS_129);
  const extra = more ? Object.fromEntries(Object.entries({ renew_days, fine_limit, damaged_pct }).filter(([, v]) => v !== undefined)) : {};
  check(await supabaseAdmin.from("lib_settings").upsert({ institution_id: inst, ...base, ...extra }, { onConflict: "institution_id" }).select("institution_id")); return settings(inst);
}
/** Whether this much unpaid stops new issues under the school's rules. */
export const blockedByFines = (owed: number, set: { block_unpaid: boolean; fine_limit: number | null }) => set.block_unpaid && owed > (set.fine_limit ?? 0);

// ═════════════ members ═════════════
async function issuesRaw(inst: string) { return check(await supabaseAdmin.from("lib_issues").select("id, copy_id, member_id, issued_on, due_on, returned_on, renewals, status").eq("institution_id", inst).order("issued_on", { ascending: false }).limit(20000)) as { id: string; copy_id: string; member_id: string; issued_on: string; due_on: string; returned_on: string | null; renewals: number; status: string }[]; }
export async function members(inst: string, kind: string) {
  const k = z.enum(["Student", "Staff"]).parse(kind); const set = await settings(inst);
  const [m, ro, st, is, fn] = await Promise.all([supabaseAdmin.from("lib_members").select("id, code, kind, student_id, staff_id, valid_until, status").eq("institution_id", inst).eq("kind", k).order("code"), roster(inst), directory(inst), issuesRaw(inst), supabaseAdmin.from("lib_fines").select("member_id, amount").eq("institution_id", inst).eq("status", "Unpaid").limit(20000)]);
  const R = new Map(ro.items.map((x) => [x.id, x])); const S = new Map(st.items.map((x) => [x.id, x])); const out = is.filter((x) => x.status === "Issued"); const F = new Map<string, number>(); for (const x of check(fn) as { member_id: string; amount: number }[]) F.set(x.member_id, (F.get(x.member_id) ?? 0) + x.amount); const now = today();
  const items = (check(m) as { id: string; code: string; kind: string; student_id: string | null; staff_id: string | null; valid_until: string; status: string }[]).map((x) => { const r = x.student_id ? R.get(x.student_id) : null; const s = x.staff_id ? S.get(x.staff_id) : null; return { id: x.id, code: x.code, name: r?.name ?? s?.name ?? "", type: x.kind, group: r?.class_label ?? s?.department ?? "", allowed: allowedFor(x.kind, r?.class_label ?? "", set), out: out.filter((y) => y.member_id === x.id).length, overdue: out.filter((y) => y.member_id === x.id && y.due_on < now).length, valid_until: x.valid_until, status: x.status, fines: F.has(x.id), fines_due: F.get(x.id) ?? 0, student_id: x.student_id, staff_id: x.staff_id }; });
  const have = new Set((check(await supabaseAdmin.from("lib_members").select("student_id, staff_id").eq("institution_id", inst)) as { student_id: string | null; staff_id: string | null }[]).flatMap((x) => [x.student_id, x.staff_id]).filter(Boolean));
  return { items, people: k === "Student" ? ro.items.filter((x) => x.status === "Enrolled" && !have.has(x.id)).map((x) => ({ id: x.id, name: `${x.name} · ${x.class_label}` })) : st.items.filter((x) => !have.has(x.id)).map((x) => ({ id: x.id, name: x.name })) };
}
function allowedFor(kind: string, classLabel: string, set: { lim_low: number; lim_high: number; lim_staff: number }) { if (kind === "Staff") return set.lim_staff; const n = Number((classLabel.match(/\b(\d{1,2})\b/) ?? [])[1]); return n >= 6 ? set.lim_high : set.lim_low; }
const yearEnd = () => { const d = new Date(Date.now() + 5.5 * 3600000); const y = d.getUTCMonth() >= 3 ? d.getUTCFullYear() + 1 : d.getUTCFullYear(); return `${y}-03-31`; };
export async function addMember(inst: string, input: unknown) {
  const i = z.object({ kind: z.enum(["Student", "Staff"]), ref_id: uid }).strict().parse(input);
  const ok = i.kind === "Student" ? !!(await rosterStudent(inst, i.ref_id)) : (await directory(inst)).items.some((x) => x.id === i.ref_id); if (!ok) throw new HttpError(404, "Person not found.");
  const dup = check(await supabaseAdmin.from("lib_members").select("id").eq("institution_id", inst).eq(i.kind === "Student" ? "student_id" : "staff_id", i.ref_id)) as unknown[]; if (dup.length) throw new HttpError(409, "Already a member.");
  return check(await supabaseAdmin.from("lib_members").insert({ institution_id: inst, kind: i.kind, [i.kind === "Student" ? "student_id" : "staff_id"]: i.ref_id, valid_until: yearEnd() }).select("id, code").single());
}
export async function enrolAll(inst: string, kind: string) {
  const k = z.enum(["Student", "Staff"]).parse(kind); const m = await members(inst, k);
  if (!m.people.length) return { added: 0 };
  check(await supabaseAdmin.from("lib_members").insert(m.people.map((p) => ({ institution_id: inst, kind: k, [k === "Student" ? "student_id" : "staff_id"]: p.id, valid_until: yearEnd() }))).select("id"));
  return { added: m.people.length };
}
export async function setMember(inst: string, id: string, input: unknown) {
  const { status } = z.object({ status: z.enum(["Active", "Blocked"]) }).strict().parse(input);
  const r = check(await supabaseAdmin.from("lib_members").update({ status }).eq("id", id).eq("institution_id", inst).select("id")) as unknown[]; if (!r.length) throw new HttpError(404, "Not found."); return { ok: true };
}

// ═════════════ issues ═════════════
export async function issues(inst: string, view?: string) {
  const full = await ready129();
  const conditions = full ? (check(await supabaseAdmin.from("lib_issues").select("id, return_condition").eq("institution_id", inst).not("return_condition", "is", null).limit(20000)) as { id: string; return_condition: string }[]) : [];
  const K = new Map(conditions.map((x) => [x.id, x.return_condition]));
  const [is, cp, bk, mb, ro, st] = await Promise.all([issuesRaw(inst), supabaseAdmin.from("lib_copies").select("id, book_id, accession_no").eq("institution_id", inst).limit(20000), supabaseAdmin.from("lib_books").select("id, title").eq("institution_id", inst), supabaseAdmin.from("lib_members").select("id, code, student_id, staff_id, kind").eq("institution_id", inst), roster(inst), directory(inst)]);
  const C = new Map((check(cp) as { id: string; book_id: string; accession_no: string }[]).map((x) => [x.id, x])); const B = new Map((check(bk) as { id: string; title: string }[]).map((x) => [x.id, x.title]));
  const M = new Map((check(mb) as { id: string; code: string; student_id: string | null; staff_id: string | null; kind: string }[]).map((x) => [x.id, x])); const R = new Map(ro.items.map((x) => [x.id, x])); const S = new Map(st.items.map((x) => [x.id, x])); const now = today();
  const items = is.map((x) => { const c = C.get(x.copy_id); const m = M.get(x.member_id); const r = m?.student_id ? R.get(m.student_id) : null; const s = m?.staff_id ? S.get(m.staff_id) : null; return { id: x.id, member_id: x.member_id, code: m?.code ?? "", condition: x.status === "Lost" ? "Lost" : K.get(x.id) ?? (x.status === "Returned" ? "Good" : ""), student_id: m?.student_id ?? null, staff_id: m?.staff_id ?? null, book_id: c?.book_id ?? "", acc_no: c?.accession_no ?? "", book: B.get(c?.book_id ?? "") ?? "", member: r?.name ?? s?.name ?? "", group: r?.class_label ?? s?.designation ?? "", issued_on: x.issued_on, due_on: x.due_on, returned_on: x.returned_on, renewals: x.renewals, status: x.status === "Issued" && x.due_on < now ? "Overdue" : x.status, kind: m?.kind ?? "Student" }; });
  const f = view === "out" ? items.filter((x) => ["Issued", "Overdue"].includes(x.status)) : view === "issued" ? items.filter((x) => x.status === "Issued") : view === "overdue" ? items.filter((x) => x.status === "Overdue") : view === "lost" ? items.filter((x) => x.status === "Lost") : items;
  return { items: f };
}
export async function issueForm(inst: string) {
  const [m, c] = await Promise.all([supabaseAdmin.from("lib_members").select("id, code, status, student_id, staff_id").eq("institution_id", inst).eq("status", "Active"), supabaseAdmin.from("lib_copies").select("id, accession_no, status, book_id, bk:book_id(title)").eq("institution_id", inst).eq("status", "Available").limit(2000)]);
  const mm = [...(await members(inst, "Student")).items, ...(await members(inst, "Staff")).items].filter((x) => x.status === "Active");
  void m; return { members: mm.map((x) => ({ id: x.id, name: `${x.name} · ${x.group}`, code: x.code })), copies: (check(c) as unknown as { id: string; accession_no: string; bk: { title: string } | { title: string }[] | null }[]).map((x) => ({ id: x.id, acc_no: x.accession_no, title: one(x.bk)?.title ?? "" })) };
}
export async function issueBook(inst: string, input: unknown) {
  const i = z.object({ acc_no: z.string().trim().min(1, "Enter the accession number."), member_id: uid, issued_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).strict().parse(input);
  // a scanned barcode (BG10002) works as well as the accession number
  const acc = i.acc_no.replace(/^bg/i, "");
  const copy = check(await supabaseAdmin.from("lib_copies").select("id, book_id, status").eq("institution_id", inst).eq("accession_no", acc).maybeSingle()) as { id: string; book_id: string; status: string } | null; if (!copy) throw new HttpError(404, "No copy has that accession number.");
  const set = await settings(inst);
  const stop = issueBlock(copy.status, set.ref_rule); if (stop) throw new HttpError(409, stop);
  const all = [...(await members(inst, "Student")).items, ...(await members(inst, "Staff")).items]; const m = all.find((x) => x.id === i.member_id); if (!m) throw new HttpError(404, "Member not found.");
  if (m.status === "Blocked") throw new HttpError(409, "That member is blocked.");
  if (m.valid_until < today()) throw new HttpError(409, "That membership has expired.");
  if (m.out >= m.allowed) throw new HttpError(409, `${m.name} already has ${m.out} of ${m.allowed} books.`);
  if (blockedByFines(m.fines_due, set)) throw new HttpError(409, set.fine_limit ? `Unpaid fines of ₹${m.fines_due.toLocaleString("en-IN")} are over the ₹${set.fine_limit.toLocaleString("en-IN")} limit. Collect them first.` : "Unpaid fines block new issues. Collect them first.");
  const from = i.issued_on ?? today(); const due = addDays(from, m.type === "Staff" ? set.days_staff : set.days_student);
  // take the copy first, only if it is still as it was read, so two desks can't issue the same one
  const took = check(await supabaseAdmin.from("lib_copies").update({ status: "Issued" }).eq("id", copy.id).eq("institution_id", inst).eq("status", copy.status).select("id")) as unknown[]; if (!took.length) throw new HttpError(409, "That copy is already issued.");
  const made = await supabaseAdmin.from("lib_issues").insert({ institution_id: inst, copy_id: copy.id, member_id: i.member_id, issued_on: from, due_on: due }).select("id").single();
  if (made.error) await supabaseAdmin.from("lib_copies").update({ status: copy.status }).eq("id", copy.id).eq("institution_id", inst); // put the copy back
  const r = check(made);
  await adjustBook(inst, copy.book_id, countChange(copy.status, "Issued"));
  const res = check(await supabaseAdmin.from("lib_reservations").select("id, book_id").eq("institution_id", inst).eq("member_id", i.member_id).eq("book_id", copy.book_id).in("status", ["Waiting", "Ready to collect"])) as { id: string }[];
  if (res.length) check(await supabaseAdmin.from("lib_reservations").update({ status: "Issued" }).in("id", res.map((x) => x.id)).eq("institution_id", inst).select("id"));
  return { ...(r as unknown as object), due };
}
/** Why a copy in this condition can't be issued, if it can't. Reference copies go out only when the school's rule allows it. */
export function issueBlock(status: string, refRule: string): string | null {
  if (status === "Available" || (status === "Reference only" && refRule === "Can be issued")) return null;
  return status === "Issued" ? "That copy is already issued." : status === "Reference only" ? "That is a reference copy. It is read in the library only." : `That copy is marked ${status.toLowerCase()}.`;
}
/** What a damaged book costs: the school's share of its price. */
export const damageFine = (price: number, pct: number) => Math.round((Math.max(0, price) * pct) / 100);
/** The late fine of one loan on a given day: days late × the daily rate, capped at the book's price when the school says so. */
export function lateFine(due: string, on: string, rate: number, price: number, maxRule: string) {
  const days = Math.max(0, daysBetween(due, on)); let amount = days * rate;
  if (maxRule !== "No limit" && price > 0) amount = Math.min(amount, price);
  return { days, amount };
}
type IssueCopy = { book_id: string; bk: { price: number; category: string } | { price: number; category: string }[] | null };
async function getIssue(inst: string, id: string) {
  const x = check(await supabaseAdmin.from("lib_issues").select("id, copy_id, member_id, due_on, renewals, status, cp:copy_id(book_id, bk:book_id(price, category))").eq("id", id).eq("institution_id", inst).maybeSingle()) as unknown as { id: string; copy_id: string; member_id: string; due_on: string; renewals: number; status: string; cp: IssueCopy | IssueCopy[] | null } | null;
  if (!x) throw new HttpError(404, "Not found."); if (x.status !== "Issued") throw new HttpError(409, "That book is not out.");
  const book = one(one(x.cp)?.bk ?? null);
  return { ...x, book_id: one(x.cp)?.book_id ?? "", price: book?.price ?? 0, category: book?.category ?? "" };
}
async function memberKind(inst: string, id: string) { return (check(await supabaseAdmin.from("lib_members").select("kind").eq("id", id).eq("institution_id", inst).single()) as { kind: string }).kind; }
/** Closes a loan once: a second click or a second desk is told it is no longer out. */
async function closeIssue(inst: string, id: string, status: "Returned" | "Lost", on: string) {
  const r = check(await supabaseAdmin.from("lib_issues").update({ status, returned_on: on }).eq("id", id).eq("institution_id", inst).eq("status", "Issued").select("id")) as unknown[];
  if (!r.length) throw new HttpError(409, "That book is not out.");
}
export async function returnBook(inst: string, id: string, input: unknown = {}, actor?: string) {
  const { condition } = z.object({ condition: z.enum(["Good", "Damaged"]).default("Good") }).strict().parse(input ?? {});
  const x = await getIssue(inst, id); const set = await settings(inst); const now = today();
  if (condition === "Damaged") await need128();
  const full = await ready129();
  // a reference copy goes back to being one
  let back: "Available" | "Reference only" | "Damaged" = condition === "Damaged" ? "Damaged" : "Available";
  if (back === "Available" && x.category && (await ready128())) {
    const cats = check(await supabaseAdmin.from("lib_categories").select("name, lending").eq("institution_id", inst)) as { name: string; lending: string }[];
    if (cats.some((c) => c.lending === "Reference" && c.name.trim().toLowerCase() === x.category.trim().toLowerCase())) back = "Reference only";
  }
  const rate = daysBetween(x.due_on, now) > 0 ? ((await memberKind(inst, x.member_id)) === "Staff" ? set.late_staff : set.late_student) : 0;
  const late = lateFine(x.due_on, now, rate, x.price, set.max_fine);
  await closeIssue(inst, id, "Returned", now);
  if (full) check(await supabaseAdmin.from("lib_issues").update({ return_condition: condition }).eq("id", id).eq("institution_id", inst).select("id"));
  check(await supabaseAdmin.from("lib_copies").update({ status: back }).eq("id", x.copy_id).eq("institution_id", inst).select("id")); await adjustBook(inst, x.book_id, countChange("Issued", back));
  if (late.amount > 0) await raiseFine(inst, { member_id: x.member_id, issue_id: id, reason: `Late return · ${late.days} days`, amount: late.amount }, late.days, actor);
  const damage = condition === "Damaged" && full ? damageFine(x.price, set.damaged_pct) : 0;
  if (damage > 0) await raiseFine(inst, { member_id: x.member_id, issue_id: id, reason: "Damaged book", amount: damage }, 0, actor);
  const w = back === "Available" ? (check(await supabaseAdmin.from("lib_reservations").select("id").eq("institution_id", inst).eq("book_id", x.book_id).eq("status", "Waiting").order("reserved_on").order("code").limit(1)) as { id: string }[]) : [];
  if (w[0]) check(await supabaseAdmin.from("lib_reservations").update({ status: "Ready to collect" }).eq("id", w[0].id).eq("institution_id", inst).select("id"));
  return { late_days: late.days, fine: late.amount + damage, late_fine: late.amount, damage_fine: damage, reserved_for_next: !!w[0] };
}
export async function renew(inst: string, id: string) {
  const x = await getIssue(inst, id); const set = await settings(inst);
  if (x.due_on < today()) throw new HttpError(409, "A book can be renewed only before its due date. Return it.");
  if (x.renewals >= set.renewals) throw new HttpError(409, `Already renewed ${set.renewals} time${set.renewals === 1 ? "" : "s"}.`);
  const waiting = check(await supabaseAdmin.from("lib_reservations").select("id").eq("institution_id", inst).eq("book_id", x.book_id).in("status", ["Waiting", "Ready to collect"]).limit(1)) as unknown[]; if (waiting.length) throw new HttpError(409, "Someone has reserved this book.");
  const days = set.renew_days ?? ((await memberKind(inst, x.member_id)) === "Staff" ? set.days_staff : set.days_student);
  check(await supabaseAdmin.from("lib_issues").update({ due_on: addDays(x.due_on, days), renewals: x.renewals + 1 }).eq("id", id).eq("institution_id", inst).select("id")); return { due: addDays(x.due_on, days) };
}
export async function markLost(inst: string, id: string, actor?: string) {
  const x = await getIssue(inst, id); const set = await settings(inst); const amount = x.price + (set.lost_rule.includes("₹50") ? 50 : 0);
  await need128(); // a copy can only be marked lost after the database update, so check before the loan is closed
  await closeIssue(inst, id, "Lost", today());
  check(await supabaseAdmin.from("lib_copies").update({ status: "Lost" }).eq("id", x.copy_id).eq("institution_id", inst).select("id")); // the copy stays on record as lost; the book has one fewer
  await adjustBook(inst, x.book_id, countChange("Issued", "Lost"));
  if (amount > 0) await raiseFine(inst, { member_id: x.member_id, issue_id: id, reason: "Lost book", amount }, 0, actor);
  return { fine: amount };
}

// ═════════════ reservations ═════════════
export async function reservations(inst: string) {
  const [r, bk, ro, st, mb] = await Promise.all([supabaseAdmin.from("lib_reservations").select("id, code, book_id, member_id, reserved_on, status").eq("institution_id", inst).order("reserved_on", { ascending: false }).order("code", { ascending: false }), supabaseAdmin.from("lib_books").select("id, title, available").eq("institution_id", inst).order("title"), roster(inst), directory(inst), supabaseAdmin.from("lib_members").select("id, student_id, staff_id").eq("institution_id", inst)]);
  const B = check(bk) as { id: string; title: string; available: number }[]; const M = check(mb) as { id: string; student_id: string | null; staff_id: string | null }[]; const R = new Map(ro.items.map((x) => [x.id, x])); const S = new Map(st.items.map((x) => [x.id, x]));
  const rows = check(r) as { id: string; code: string; book_id: string; member_id: string; reserved_on: string; status: string }[];
  const who = (id: string) => { const m = M.find((x) => x.id === id); const a = m?.student_id ? R.get(m.student_id) : null; const b = m?.staff_id ? S.get(m.staff_id) : null; return { name: a?.name ?? b?.name ?? "", group: a?.class_label ?? b?.designation ?? "" }; };
  const live = rows.filter((x) => ["Waiting", "Ready to collect"].includes(x.status));
  const queue = (x: (typeof rows)[number]) => live.filter((y) => y.book_id === x.book_id && (y.reserved_on < x.reserved_on || (y.reserved_on === x.reserved_on && y.code <= x.code))).length;
  return { books: B.map((x) => ({ id: x.id, title: x.title })), members: [...(await members(inst, "Student")).items, ...(await members(inst, "Staff")).items].map((x) => ({ id: x.id, name: x.name, group: x.group })), items: rows.map((x) => ({ ...x, book: B.find((y) => y.id === x.book_id)?.title ?? "", member: who(x.member_id).name, group: who(x.member_id).group, position: ["Waiting", "Ready to collect"].includes(x.status) ? queue(x) : 0 })) };
}
export async function addReservation(inst: string, input: unknown) {
  const i = z.object({ book_id: uid, member_id: uid }).strict().parse(input);
  const b = check(await supabaseAdmin.from("lib_books").select("id, available").eq("id", i.book_id).eq("institution_id", inst).maybeSingle()) as { id: string; available: number } | null; if (!b) throw new HttpError(404, "Book not found.");
  if (!check(await supabaseAdmin.from("lib_members").select("id").eq("id", i.member_id).eq("institution_id", inst).maybeSingle())) throw new HttpError(404, "Member not found.");
  const dup = check(await supabaseAdmin.from("lib_reservations").select("id").eq("book_id", i.book_id).eq("member_id", i.member_id).in("status", ["Waiting", "Ready to collect"])) as unknown[]; if (dup.length) throw new HttpError(409, "Already reserved by that member.");
  return check(await supabaseAdmin.from("lib_reservations").insert({ institution_id: inst, ...i, reserved_on: today(), status: b.available > 0 ? "Ready to collect" : "Waiting" }).select("id, code").single());
}
export async function cancelReservation(inst: string, id: string) {
  const r = check(await supabaseAdmin.from("lib_reservations").update({ status: "Cancelled" }).eq("id", id).eq("institution_id", inst).in("status", ["Waiting", "Ready to collect"]).select("id")) as unknown[]; if (!r.length) throw new HttpError(409, "That can't be cancelled."); return { ok: true };
}

// ═════════════ fines ═════════════
type FineRow = { id: string; code: string; member_id: string; issue_id: string | null; reason: string; amount: number; fined_on: string; status: string; mode?: string | null; settled_on?: string | null; fee_fine_id?: string | null; waive_reason?: string | null; settled_by?: string | null };
/** How a student's library fine reads in Fee & Finance; the accounts books post it to Library fines. */
export const feeReason = (code: string, reason: string) => `Library fine ${code} · ${reason}`.slice(0, 80);
/** Puts a student's library fine into Fee & Finance as well, once, and remembers which fine it is. */
async function linkFeeFine(inst: string, f: { id: string; code: string; member_id: string; reason: string; amount: number }, daysLate: number, actor?: string): Promise<string | null> {
  const m = check(await supabaseAdmin.from("lib_members").select("student_id").eq("id", f.member_id).eq("institution_id", inst).maybeSingle()) as { student_id: string | null } | null;
  if (!m?.student_id) return null; // staff fines stay with the library
  const made = (await addFeeFine(inst, { student_id: m.student_id, reason: feeReason(f.code, f.reason), amount: f.amount, days_late: Math.min(3650, daysLate) }, actor)) as unknown as { id: string };
  check(await supabaseAdmin.from("lib_fines").update({ fee_fine_id: made.id }).eq("id", f.id).eq("institution_id", inst).select("id"));
  return made.id;
}
async function raiseFine(inst: string, row: { member_id: string; issue_id: string; reason: string; amount: number }, daysLate: number, actor?: string) {
  const made = check(await supabaseAdmin.from("lib_fines").insert({ institution_id: inst, ...row }).select("id, code").single()) as { id: string; code: string };
  // before migration 128 there is nowhere to remember the link; it is made when the fine is collected after the update
  if (await ready128()) await linkFeeFine(inst, { ...made, member_id: row.member_id, reason: row.reason, amount: row.amount }, daysLate, actor).catch((e) => console.error("Library fine not copied to Fee & Finance:", e instanceof Error ? e.message : e));
}
export async function fines(inst: string) {
  const full = await ready128(); const more = await ready129();
  const cols = "id, code, member_id, issue_id, reason, amount, fined_on, status" + (full ? ", mode, settled_on" : "") + (more ? ", waive_reason, settled_by" : "");
  const [f, mb, ro, st, is, cp, bk] = await Promise.all([supabaseAdmin.from("lib_fines").select(cols).eq("institution_id", inst).order("fined_on", { ascending: false }).order("code", { ascending: false }), supabaseAdmin.from("lib_members").select("id, code, student_id, staff_id, kind").eq("institution_id", inst), roster(inst), directory(inst), issuesRaw(inst), supabaseAdmin.from("lib_copies").select("id, book_id, accession_no").eq("institution_id", inst).limit(20000), supabaseAdmin.from("lib_books").select("id, title").eq("institution_id", inst)]);
  const M = check(mb) as { id: string; code: string; student_id: string | null; staff_id: string | null; kind: string }[]; const R = new Map(ro.items.map((x) => [x.id, x])); const S = new Map(st.items.map((x) => [x.id, x])); const C = check(cp) as { id: string; book_id: string; accession_no: string }[]; const B = check(bk) as { id: string; title: string }[];
  return { items: (check(f) as unknown as FineRow[]).map((x) => { const m = M.find((y) => y.id === x.member_id); const i = is.find((y) => y.id === x.issue_id); const c = C.find((y) => y.id === i?.copy_id); const r = m?.student_id ? R.get(m.student_id) : null; const s = m?.staff_id ? S.get(m.staff_id) : null; return { ...x, kind: m?.kind ?? "Student", card: m?.code ?? "", member: r?.name ?? s?.name ?? "", group: r?.class_label ?? s?.designation ?? "", acc_no: c?.accession_no ?? "", book: B.find((y) => y.id === c?.book_id)?.title ?? "—" }; }) };
}
/** Collect or waive. A student's fine goes through the Fee & Finance fine, so the money is the same there. The library
 *  desk may waive with a reason; anyone else waives under the school's fee waiver rule. */
export async function settleFine(inst: string, id: string, input: unknown, role: string, actor?: string) {
  const i = z.object({ status: z.enum(["Paid", "Waived"]), mode: z.enum(["Cash", "UPI", "Card", "Cheque", "Bank"]).optional(), reason: z.string().trim().min(2).max(80).optional() }).strict().parse(input);
  const full = await ready128(); const more = await ready129();
  const f = check(await supabaseAdmin.from("lib_fines").select("id, code, member_id, reason, amount, status" + (full ? ", fee_fine_id" : "")).eq("id", id).eq("institution_id", inst).maybeSingle()) as unknown as FineRow | null;
  if (!f) throw new HttpError(404, "Not found."); if (f.status !== "Unpaid") throw new HttpError(409, "That fine is already settled.");
  const desk = role === "Librarian";
  if (i.status === "Waived") {
    if (desk) { if (!more) throw new HttpError(409, NEEDS_129); if (!i.reason) throw new HttpError(400, "Choose why the fine is waived."); }
    else { const waiver = (await feeSettings(inst)).fine_waiver; if (!mayWaive(waiver, role)) throw new HttpError(403, `Only the ${waiver} can waive fines.`); }
  }
  const mode = i.status === "Paid" ? i.mode ?? "Cash" : null;
  // a student who has left the school has no Fee & Finance record to add to: the library still takes the money
  const feeId = full ? f.fee_fine_id ?? (await linkFeeFine(inst, f, 0, actor).catch((e) => { if (e instanceof HttpError && e.status === 404) return null; throw e; })) : null;
  if (feeId) {
    const there = check(await supabaseAdmin.from("fee_fines").select("status, mode, settled_on").eq("id", feeId).eq("institution_id", inst).maybeSingle()) as { status: string; mode: string | null; settled_on: string | null } | null;
    if (there && there.status !== "Unpaid") { check(await supabaseAdmin.from("lib_fines").update({ status: there.status, mode: there.mode, settled_on: there.settled_on }).eq("id", id).eq("institution_id", inst).select("id")); throw new HttpError(409, "That fine was already settled in Fee & Finance."); }
    if (there) await settleFeeFine(inst, feeId, mode ? { status: i.status, mode } : { status: i.status }, role, desk);
  }
  const set = { status: i.status, ...(full ? { mode, settled_on: today() } : {}), ...(more ? { settled_by: actor ?? null, waive_reason: i.status === "Waived" ? i.reason ?? null : null } : {}) };
  const r = check(await supabaseAdmin.from("lib_fines").update(set).eq("id", id).eq("institution_id", inst).select("id")) as unknown[]; if (!r.length) throw new HttpError(404, "Not found.");
  return { ok: true };
}

// ═════════════ inventory items ═════════════
export async function itemCategories(inst: string) {
  const [c, i] = await Promise.all([supabaseAdmin.from("inv_categories").select("id, name, status").eq("institution_id", inst).order("name"), supabaseAdmin.from("inv_items").select("category_id, in_stock, unit_price, reorder_at").eq("institution_id", inst)]);
  const I = check(i) as { category_id: string | null; in_stock: number; unit_price: number; reorder_at: number }[]; return { items: (check(c) as { id: string; name: string; status: string }[]).map((x) => { const m = I.filter((y) => y.category_id === x.id); return { ...x, items: m.length, stock_value: m.reduce((n, y) => n + y.in_stock * y.unit_price, 0), low: m.filter((y) => y.in_stock <= y.reorder_at).length }; }) };
}
export async function addItemCategory(inst: string, input: unknown) {
  const i = z.object({ name: z.string().trim().min(2, "Enter the category.").max(80) }).strict().parse(input);
  if ((check(await supabaseAdmin.from("inv_categories").select("id").eq("institution_id", inst).ilike("name", i.name)) as unknown[]).length) throw new HttpError(409, "That category exists.");
  return check(await supabaseAdmin.from("inv_categories").insert({ institution_id: inst, name: i.name }).select("id").single());
}
export async function setItemCategory(inst: string, id: string, input: unknown) {
  const { status } = z.object({ status: z.enum(["Active", "Inactive"]) }).strict().parse(input);
  const r = check(await supabaseAdmin.from("inv_categories").update({ status }).eq("id", id).eq("institution_id", inst).select("id")) as unknown[]; if (!r.length) throw new HttpError(404, "Not found."); return { ok: true };
}
export async function items(inst: string) {
  const [i, c] = await Promise.all([supabaseAdmin.from("inv_items").select("id, code, name, category_id, unit, in_stock, reorder_at, unit_price").eq("institution_id", inst).order("code"), itemCategories(inst)]);
  return { categories: c.items.filter((x) => x.status === "Active").map((x) => ({ id: x.id, name: x.name })), items: (check(i) as { id: string; code: string; name: string; category_id: string | null; unit: string; in_stock: number; reorder_at: number; unit_price: number }[]).map((x) => ({ ...x, category: c.items.find((y) => y.id === x.category_id)?.name ?? "—", status: x.in_stock <= x.reorder_at ? "Low stock" : "In stock" })) };
}
const itemIn = z.object({ name: z.string().trim().min(2, "Enter the item.").max(160), category_id: uid.nullable().optional(), unit: z.string().trim().max(20).optional(), in_stock: z.number().int().min(0).max(10_000_000), reorder_at: z.number().int().min(0).max(10_000_000), unit_price: z.number().int().min(0).max(10_000_000) }).strict();
export async function addItem(inst: string, input: unknown) {
  const i = itemIn.extend({ code: z.string().trim().max(12).optional() }).parse(input);
  if (i.category_id && !check(await supabaseAdmin.from("inv_categories").select("id").eq("id", i.category_id).eq("institution_id", inst).maybeSingle())) throw new HttpError(404, "Category not found.");
  if (i.code && (check(await supabaseAdmin.from("inv_items").select("id").eq("institution_id", inst).eq("code", i.code)) as unknown[]).length) throw new HttpError(409, "That item code is used.");
  const { code, ...rest } = i; return check(await supabaseAdmin.from("inv_items").insert({ institution_id: inst, ...(code ? { code } : {}), ...rest, category_id: rest.category_id ?? null, unit: rest.unit || "pieces" }).select("id, code").single());
}
export async function updateItem(inst: string, id: string, input: unknown) {
  const i = itemIn.parse(input); const r = check(await supabaseAdmin.from("inv_items").update({ ...i, category_id: i.category_id ?? null, unit: i.unit || "pieces" }).eq("id", id).eq("institution_id", inst).select("id")) as unknown[]; if (!r.length) throw new HttpError(404, "Not found."); return { ok: true };
}
