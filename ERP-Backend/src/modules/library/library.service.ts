import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import * as lib from "../school/lib.service";
import * as lb2 from "../school/lib2.service";
import { all, books, copyRows, today } from "./library-data";
import { parentsOf } from "./library-desks.service";
import { clearDept, libraryOwed } from "../school/hr4.service";
import { directory } from "../school/hr.service";
import { schoolTextChannels, sendSchoolText } from "../messaging/messaging.service";
import { alertTitle, openAlerts } from "../school/gate-shared";
import { whatsappRefusals } from "../parent/parent-profile.service";

/**
 * The Library portal. Books, copies, members, loans and fines are the School Admin library module's own records; the
 * circulation rules (limits, return periods, fines, waivers) are the ones the School Admin sets.
 */
const uid = z.string().uuid("Invalid id.");
export { today };
const nice = (d: string) => new Date(d + "T00:00:00Z").toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "UTC" });
const money = (n: number) => `₹${n.toLocaleString("en-IN")}`;
const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const lc = (s: string) => s.trim().toLowerCase();
const one = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? v[0] ?? null : v ?? null);
const BASE = "/library";
export const HREF = {
  dashboard: `${BASE}/dashboard/library-dashboard`, books: `${BASE}/books/books-accession`, members: `${BASE}/members/members`,
  issue: `${BASE}/issue/issue-books`, returns: `${BASE}/returns/return-renew`, fines: `${BASE}/fines/fines`,
};
type Loan = Awaited<ReturnType<typeof lb2.issues>>["items"][number];
const isOut = (l: { status: string }) => l.status === "Issued" || l.status === "Overdue";
interface Owed { id: string; member_id: string; amount: number }
const unpaidFines = (inst: string) => supabaseAdmin.from("lib_fines").select("id, member_id, amount").eq("institution_id", inst).eq("status", "Unpaid").limit(20000);

/** Overdue loans, longest first, each with the fine it has run up to today. */
export function overdueList<L extends { status: string; due_on: string; kind: string; book_id: string }>(loans: L[], on: string, set: { late_student: number; late_staff: number; max_fine: string }, price: Map<string, number>) {
  return loans.filter((l) => isOut(l) && l.due_on < on).sort((a, b) => a.due_on.localeCompare(b.due_on))
    .map((l) => ({ ...l, ...lb2.lateFine(l.due_on, on, l.kind === "Staff" ? set.late_staff : set.late_student, price.get(l.book_id) ?? 0, set.max_fine) }));
}

// ═════════════ dashboard ═════════════
export const COPY_STATES = ["Available", "Issued", "Reference only", "Damaged", "Lost"] as const;
export async function dashboard(inst: string) {
  const on = today();
  const [bk, cp, loans, set, due] = await Promise.all([books(inst), copyRows(inst), lb2.issues(inst), lb2.settings(inst), unpaidFines(inst)]);
  const price = new Map(bk.map((b) => [b.id, b.price]));
  const late = overdueList(loans.items, on, set, price);
  const owed = check(due) as Owed[];
  const issued = loans.items.filter((l) => l.issued_on === on); const returned = loans.items.filter((l) => l.status === "Returned" && l.returned_on === on);
  const row = (kind: "Issued" | "Returned", l: Loan) => ({ key: `${kind}:${l.id}`, kind, title: l.book, member: l.member, due_on: l.due_on, acc_no: l.acc_no });
  return {
    date: on, per_day: set.late_student,
    on_loan: loans.items.filter(isOut).length, copies: bk.reduce((n, b) => n + b.copies, 0),
    overdue_count: late.length, issued_today: issued.length, returned_today: returned.length,
    fines_due: owed.reduce((n, f) => n + f.amount, 0), fine_members: new Set(owed.map((f) => f.member_id)).size,
    overdue: late.slice(0, 6).map((l) => ({ id: l.id, title: l.book, member: l.member, group: l.group, due_on: l.due_on, fine: l.amount })),
    by_status: COPY_STATES.map((status) => ({ status, count: cp.filter((c) => c.status === status).length })),
    activity: [...issued.map((l) => row("Issued", l)), ...returned.map((l) => row("Returned", l))].slice(0, 12),
  };
}

// ═════════════ notifications and the bell ═════════════
export interface Note { key: string; tone: "bad" | "warn" | "info"; mark: string; title: string; note: string; when: string; href: string; read: boolean }
const SUBJECT = { overdue: "Library book overdue", due: "Library book due today" } as const;
async function remindedToday(inst: string) {
  return check(await supabaseAdmin.from("parent_messages").select("student_id, subject, body").eq("institution_id", inst).eq("direction", "out").eq("sent_on", today()).in("subject", [SUBJECT.overdue, SUBJECT.due]).limit(20000)) as { student_id: string | null; subject: string; body: string | null }[];
}
export async function notifications(inst: string, profile: string): Promise<{ items: Note[]; unread: number }> {
  const on = today();
  const [loans, due, ready, damaged, exits, tickets, sent, reads, alerts] = await Promise.all([
    lb2.issues(inst), unpaidFines(inst),
    supabaseAdmin.from("lib_reservations").select("id, code, reserved_on, b:book_id(title)").eq("institution_id", inst).eq("status", "Ready to collect").limit(20),
    supabaseAdmin.from("lib_copies").select("id, accession_no, b:book_id(title)").eq("institution_id", inst).eq("status", "Damaged").limit(20),
    clearance(inst),
    supabaseAdmin.from("hd_tickets").select("id, code, subject").eq("institution_id", inst).eq("created_by", profile).eq("status", "Waiting on you").limit(20),
    remindedToday(inst),
    supabaseAdmin.from("staff_notification_reads").select("key").eq("profile_id", profile).limit(5000),
    openAlerts(inst),
  ]);
  const R = new Set(((check(reads) ?? []) as { key: string }[]).map((x) => x.key));
  const items: Note[] = [];
  const add = (n: Omit<Note, "read">) => items.push({ ...n, key: n.key.slice(0, 120), read: R.has(n.key.slice(0, 120)) });
  for (const a of alerts) add({ key: `alert:${a.id}`, tone: "bad", mark: "!", title: alertTitle(a), note: a.message, when: "Today", href: `${HREF.dashboard}?tab=notifications` });
  const late = loans.items.filter((l) => l.status === "Overdue");
  if (late.length) add({ key: `lib-overdue:${on}:${late.length}`, tone: "bad", mark: "!", title: `${plural(late.length, "book")} overdue`, note: sent.some((m) => m.subject === SUBJECT.overdue) ? "Reminders sent today" : "Reminders not yet sent", when: "Today", href: `${HREF.returns}?tab=overdue` });
  for (const l of loans.items.filter((x) => isOut(x) && x.due_on === on).slice(0, 10)) add({ key: `lib-due:${l.id}:${on}`, tone: "warn", mark: "D", title: `${l.book} due today`, note: [l.member, l.group].filter(Boolean).join(" · "), when: "Today", href: `${HREF.issue}?tab=on-loan` });
  const owed = check(due) as Owed[]; const total = owed.reduce((n, f) => n + f.amount, 0);
  if (owed.length) add({ key: `lib-fines:${owed.length}:${total}`, tone: "warn", mark: "₹", title: "Fines waiting to be collected", note: `${money(total)} · ${plural(new Set(owed.map((f) => f.member_id)).size, "member")}`, when: "Today", href: `${HREF.fines}?tab=due` });
  for (const r of (check(ready) ?? []) as unknown as { id: string; code: string; reserved_on: string; b: { title: string } | { title: string }[] | null }[]) add({ key: `lib-ready:${r.id}`, tone: "info", mark: "R", title: `${one(r.b)?.title ?? "A reserved book"} is ready to collect`, note: r.code, when: nice(r.reserved_on), href: `${HREF.issue}?tab=desk` });
  for (const c of (check(damaged) ?? []) as unknown as { id: string; accession_no: string; b: { title: string } | { title: string }[] | null }[]) add({ key: `lib-damaged:${c.id}`, tone: "info", mark: "R", title: `${one(c.b)?.title ?? "A book"} copy marked damaged`, note: `Acc. ${c.accession_no}`, when: "", href: `${HREF.books}?tab=register&q=${encodeURIComponent(c.accession_no)}` });
  for (const x of exits.items.filter((e) => e.state === "Pending")) add({ key: `exit:${x.id}`, tone: "info", mark: "E", title: `${x.name} is leaving · library clearance pending`, note: x.check, when: `Last day ${nice(x.last_day)}`, href: `${HREF.dashboard}?tab=staff-exit-clearance` });
  for (const t of (check(tickets) ?? []) as { id: string; code: string; subject: string }[]) add({ key: `hd:${t.id}`, tone: "warn", mark: "?", title: `${t.code} is waiting on you`, note: t.subject, when: "", href: `${BASE}/dashboard/help-desk?tab=my-requests` });
  return { items, unread: items.filter((n) => !n.read).length };
}
export async function markRead(inst: string, profile: string, input: unknown) {
  const { keys } = z.object({ keys: z.array(z.string().max(120)).max(200).optional() }).strict().parse(input ?? {});
  const list = keys?.length ? keys : (await notifications(inst, profile)).items.map((n) => n.key);
  if (list.length) check(await supabaseAdmin.from("staff_notification_reads").upsert(list.map((key) => ({ profile_id: profile, key })), { onConflict: "profile_id,key" }).select("key"));
  return { ok: true };
}

export async function me(inst: string, profile: string) {
  const [who, n, late] = await Promise.all([
    supabaseAdmin.from("user_profiles").select("designation").eq("id", profile).eq("institution_id", inst).maybeSingle(),
    notifications(inst, profile),
    supabaseAdmin.from("lib_issues").select("id", { count: "exact", head: true }).eq("institution_id", inst).eq("status", "Issued").lt("due_on", today()),
  ]);
  return { line: (check(who) as { designation: string | null } | null)?.designation || "Librarian", badges: { overdue: late.count ?? 0, unread: n.unread } };
}

// ═════════════ overdue desk ═════════════
/** Overdue books, longest first, with the fine so far and who to contact: the student's parent, or the staff member. */
export async function overdue(inst: string) {
  const [loans, set, bk, dir] = await Promise.all([lb2.issues(inst, "overdue"), lb2.settings(inst), books(inst), directory(inst)]);
  const parents = await parentsOf(inst, [...new Set(loans.items.map((l) => l.student_id ?? "").filter(Boolean))]);
  const S = new Map(dir.items.map((x) => [x.id, x]));
  const items = overdueList(loans.items, today(), set, new Map(bk.map((b) => [b.id, b.price]))).map((l) => {
    const p = l.student_id ? parents.get(l.student_id) : null; const w = l.staff_id ? S.get(l.staff_id) : null;
    return { id: l.id, acc_no: l.acc_no, book: l.book, member: l.member, group: l.group, code: l.code, kind: l.kind, due_on: l.due_on, days_late: l.days, fine: l.amount, contact: { name: p?.name ?? w?.name ?? "", phone: p?.phone ?? w?.mobile ?? "" } };
  });
  return { items };
}

// ═════════════ top bar search: title, accession no., barcode or member ═════════════
export async function search(inst: string, raw: unknown) {
  const q = String(raw ?? "").trim().toLowerCase().slice(0, 60);
  if (q.length < 2) return { hits: [] };
  const [bk, cp, st, sf] = await Promise.all([books(inst), copyRows(inst), lb2.members(inst, "Student"), lb2.members(inst, "Staff")]);
  const title = new Map(bk.map((b) => [b.id, b.title]));
  const find = (href: string, tab: string, text: string) => `${href}?tab=${tab}&q=${encodeURIComponent(text)}`;
  return {
    hits: [
      ...bk.filter((b) => `${b.title} ${b.author} ${b.isbn ?? ""}`.toLowerCase().includes(q)).slice(0, 8).map((b) => ({ type: "book" as const, id: b.id, title: b.title, subtitle: [b.author, `${b.available} of ${b.copies} in`].filter(Boolean).join(" · "), href: find(HREF.books, "catalogue", b.title) })),
      ...cp.filter((c) => c.accession_no.includes(q) || c.barcode.toLowerCase().includes(q)).slice(0, 8).map((c) => ({ type: "copy" as const, id: c.id, title: `Acc. ${c.accession_no} · ${title.get(c.book_id) ?? ""}`, subtitle: [c.barcode, c.status].filter(Boolean).join(" · "), href: find(HREF.books, "register", c.accession_no) })),
      ...[...st.items, ...sf.items].filter((m) => `${m.name} ${m.code}`.toLowerCase().includes(q)).slice(0, 8).map((m) => ({ type: "member" as const, id: m.id, title: m.name, subtitle: [m.code, m.group, `${m.out} of ${m.allowed} books`].filter(Boolean).join(" · "), href: `${find(HREF.members, "members", m.name)}&kind=${m.type}` })),
    ],
  };
}

// ═════════════ categories ═════════════
interface Category { id: string; name: string; shelf: string; status: string; code?: string; class_no?: string; description?: string; lending?: "Issue" | "Reference" }
async function categoryRows(inst: string) {
  return check(await supabaseAdmin.from("lib_categories").select("id, name, shelf, status" + ((await lib.ready128()) ? ", code, class_no, description, lending" : "")).eq("institution_id", inst).order((await lib.ready128()) ? "code" : "name").limit(2000)) as unknown as Category[];
}
export async function categories(inst: string) {
  const [c, b] = await Promise.all([categoryRows(inst), books(inst)]);
  const uncatalogued = [...new Set(b.map((x) => x.category.trim()).filter((n) => n && !c.some((x) => lc(x.name) === lc(n))))];
  return {
    unlisted: uncatalogued.length,
    items: c.map((x) => { const mine = b.filter((y) => lc(y.category) === lc(x.name)); return { id: x.id, code: x.code ?? "", name: x.name, description: x.description ?? "", class_no: x.class_no ?? "", shelf: x.shelf, titles: mine.length, copies: mine.reduce((n, y) => n + y.copies, 0), lending: x.status !== "Active" ? "Inactive" : x.lending === "Reference" ? "Reference only" : "Available", status: x.status }; }),
  };
}
export async function addCategory(inst: string, input: unknown) {
  const i = z.object({ name: z.string().trim().min(2, "Enter the category name.").max(80), class_no: z.string().trim().max(20).default(""), shelf: z.string().trim().max(30).default(""), lending: z.enum(["Issue", "Reference"]).default("Issue"), description: z.string().trim().max(160).default("") }).strict().parse(input);
  await lib.need128();
  if ((await categoryRows(inst)).some((c) => lc(c.name) === lc(i.name))) throw new HttpError(409, "That category already exists.");
  const code = lib.nextCategoryCode(await lib.categoryCodes(inst));
  check(await supabaseAdmin.from("lib_categories").insert({ institution_id: inst, code, ...i }).select("id"));
  return { code };
}

// ═════════════ catalogue and accession ═════════════
export async function catalogue(inst: string) {
  const [bk, cats, out] = await Promise.all([books(inst), categoryRows(inst), supabaseAdmin.from("lib_issues").select("due_on").eq("institution_id", inst).eq("status", "Issued").limit(20000)]);
  const loans = check(out) as { due_on: string }[];
  const copies = bk.reduce((n, b) => n + b.copies, 0);
  return {
    titles: bk.length, categories: cats.length, copies, on_loan: loans.length, overdue: loans.filter((l) => l.due_on < today()).length, available: bk.reduce((n, b) => n + b.available, 0),
    items: bk.map((b) => ({ id: b.id, title: b.title, author: b.author, category: b.category, publisher: b.publisher, year: b.pub_year ?? null, isbn: b.isbn ?? "", available: b.available, copies: b.copies, price: b.price })).sort((a, b) => a.category.localeCompare(b.category) || a.title.localeCompare(b.title)),
  };
}
export async function newBook(inst: string) {
  const [cats, next] = await Promise.all([categoryRows(inst), lib.nextAccession(inst)]);
  return { categories: cats.filter((c) => c.status === "Active").map((c) => c.name), next_accession: next };
}
/** The call number on the spine: class number and the first three letters of the author's surname, e.g. 823 TAG. */
export function callNumber(classNo: string, author: string, title: string) {
  const words = author.replace(/[^\p{L}\s]/gu, " ").trim().split(/\s+/).filter(Boolean);
  const mark = (words.at(-1) ?? title.replace(/[^\p{L}]/gu, "")).slice(0, 3).toUpperCase();
  return [classNo.trim(), mark].filter(Boolean).join(" ").slice(0, 40);
}
/** A shelf range such as "A1–A4" puts a new copy on its first shelf. */
export const firstShelf = (shelf: string) => shelf.split(/\s*[–—-]\s*/)[0]!.trim().slice(0, 30);
const bookIn = z.object({
  title: z.string().trim().min(1, "Enter the title.").max(200), author: z.string().trim().max(120).default(""), publisher: z.string().trim().max(80).default(""),
  isbn: z.string().trim().max(20).regex(/^[0-9Xx -]*$/, "An ISBN has digits, spaces or hyphens only.").default(""), year: z.number().int().min(1000).max(2100).optional(),
  category: z.string().trim().min(1, "Choose the category.").max(80), price: z.number().int().min(0).max(1_000_000), copies: z.number().int().min(1, "Enter the number of copies.").max(100),
  source: z.enum(["Purchase", "Donation"]), source_ref: z.string().trim().max(80).default(""),
}).strict();
export async function addBook(inst: string, input: unknown) {
  const i = bookIn.parse(input);
  await lib.need128();
  const [cats, have] = await Promise.all([categoryRows(inst), books(inst)]);
  const cat = cats.find((c) => c.status === "Active" && lc(c.name) === lc(i.category));
  if (!cat) throw new HttpError(400, "Choose a category from the list. Add it under Categories first.");
  if (i.isbn && have.some((b) => b.isbn && b.isbn.replace(/\D/g, "") === i.isbn.replace(/\D/g, "") && lc(b.title) === lc(i.title))) throw new HttpError(409, "That title is already in the catalogue. Open it and add copies.");
  const book_no = `B${String(Math.max(0, ...have.map((b) => Number(b.book_no.replace(/\D/g, "")) || 0)) + 1).padStart(2, "0")}`;
  const shelf = cat.lending === "Reference";
  const book = check(await supabaseAdmin.from("lib_books").insert({ institution_id: inst, book_no, title: i.title, author: i.author, publisher: i.publisher, isbn: i.isbn, pub_year: i.year ?? null, category: cat.name, price: i.price, copies: i.copies, available: shelf ? 0 : i.copies }).select("id").single()) as { id: string };
  try {
    const made = await lib.insertCopies(inst, book.id, i.copies, { shelf: firstShelf(cat.shelf), call_no: callNumber(cat.class_no ?? "", i.author, i.title), source: i.source, source_ref: i.source_ref, status: shelf ? "Reference only" : "Available" });
    return { id: book.id, copies: made.length, first: made[0]!.accession_no, last: made.at(-1)!.accession_no };
  } catch (e) {
    await supabaseAdmin.from("lib_books").delete().eq("id", book.id).eq("institution_id", inst); // no book without its copies
    throw e;
  }
}
/** Every physical copy, newest first. */
export async function register(inst: string) {
  const [bk, cp] = await Promise.all([books(inst), copyRows(inst)]);
  const B = new Map(bk.map((b) => [b.id, b])); const n = new Map<string, number>();
  const items = [...cp].sort((a, b) => Number(a.accession_no) - Number(b.accession_no)).map((c) => { const k = (n.get(c.book_id) ?? 0) + 1; n.set(c.book_id, k); return { id: c.id, book_id: c.book_id, accession_no: c.accession_no, barcode: c.barcode, title: B.get(c.book_id)?.title ?? "", copy: k, call_no: c.call_no, shelf: c.shelf, status: c.status }; });
  return { items: items.reverse(), next_accession: lib.nextAccessionAfter(cp.map((c) => c.accession_no)) };
}

// ═════════════ reminders ═════════════
export const reminderText = (l: { member: string; book: string; acc_no: string; due_on: string }, fine: number, on: string) =>
  l.due_on < on
    ? `${l.member}: "${l.book}" (Acc. ${l.acc_no}) was due on ${nice(l.due_on)}. Please return it to the library.${fine ? ` Fine so far ${money(fine)}.` : ""}`
    : `${l.member}: your library book "${l.book}" (Acc. ${l.acc_no}) is due today.`;
interface StaffNote { staff_id: string; sent_on: string; created_at: string; kind: string; channel: string; body: string; delivered: boolean }
/** Reminders sent to staff borrowers (none can be recorded before migration 129). */
async function staffReminders(inst: string, since: string) {
  if (!(await lb2.ready129())) return [] as (StaffNote & { issue_id: string })[];
  return check(await supabaseAdmin.from("lib_staff_reminders").select("staff_id, issue_id, sent_on, created_at, kind, channel, body, delivered").eq("institution_id", inst).gte("sent_on", since).order("created_at", { ascending: false }).limit(5000)) as (StaffNote & { issue_id: string })[];
}
/** Reminds about books that are overdue or due today, once a day for each book: parents for students, staff directly. */
export async function sendReminders(inst: string, profile: string, mods: string[], input: unknown) {
  const i = z.object({ kind: z.enum(["overdue", "due"]), issue_ids: z.array(uid).min(1).max(2000).optional() }).strict().parse(input);
  const on = today();
  const [loans, set, bk, sent, sentStaff] = await Promise.all([lb2.issues(inst), lb2.settings(inst), books(inst), remindedToday(inst), staffReminders(inst, on)]);
  const price = new Map(bk.map((b) => [b.id, b.price]));
  const want = i.issue_ids ? new Set(i.issue_ids) : null;
  const targets = loans.items.filter((l) => isOut(l) && (i.kind === "overdue" ? l.due_on < on : l.due_on === on) && (!want || want.has(l.id)));
  if (!targets.length) throw new HttpError(409, i.kind === "overdue" ? "No books are overdue." : "No books are due today.");
  const students = targets.filter((l) => l.student_id); const staffLoans = targets.filter((l) => l.staff_id);
  const fresh = students.filter((l) => !sent.some((m) => m.student_id === l.student_id && (m.body ?? "").includes(`(Acc. ${l.acc_no})`)));
  const freshStaff = staffLoans.filter((l) => !sentStaff.some((m) => m.issue_id === l.id));
  const parents = await parentsOf(inst, [...new Set(fresh.map((l) => l.student_id!))]);
  const words = (l: (typeof targets)[number]) => reminderText(l, lb2.lateFine(l.due_on, on, l.kind === "Staff" ? set.late_staff : set.late_student, price.get(l.book_id) ?? 0, set.max_fine).amount, on);
  const msgs: Record<string, unknown>[] = []; const texts: { id: string; who: string; phone: string; message: string }[] = [];
  for (const l of fresh) {
    const p = parents.get(l.student_id!); if (!p) continue;
    msgs.push({ institution_id: inst, kind: "notification", guardian_id: p.guardian_id, student_id: l.student_id, subject: SUBJECT[i.kind], body: words(l), created_by: profile });
    texts.push({ id: l.id, who: p.guardian_id, phone: p.phone, message: words(l) });
  }
  if (msgs.length) check(await supabaseAdmin.from("parent_messages").insert(msgs).select("id"));
  // texts go out too when the school's plan has them and the platform has set the provider up
  const channels = texts.length || freshStaff.length ? (await schoolTextChannels("library_reminder")).filter((c) => mods.includes(c === "sms" ? "sms_whatsapp" : "whatsapp")) : [];
  let texted = 0;
  const text = async (t: { id: string; phone: string; message: string }, channel: "sms" | "whatsapp") => sendSchoolText({ key: "library_reminder", institutionId: inst, channels: [channel], phones: [t.phone], variables: { message: t.message }, relatedId: t.id, createdBy: profile });
  if (channels.length) {
    // parents who withdrew WhatsApp consent in the Parent portal are left out of WhatsApp (SMS is not affected)
    const refused = channels.includes("whatsapp") ? await whatsappRefusals(inst) : new Set<string>();
    for (const t of texts) for (const channel of channels) if (t.phone && (channel !== "whatsapp" || !refused.has(t.who))) texted += await text(t, channel);
  }
  let staffTold = 0; let staffMissed = 0; let staffSkipped = 0;
  if (freshStaff.length) {
    if (!(await lb2.ready129())) staffSkipped = freshStaff.length;
    else {
      const dir = new Map((await directory(inst)).items.map((s) => [s.id, s]));
      const teachers = new Set((check(await supabaseAdmin.from("user_profiles").select("id, roles:role_id!inner(name)").eq("institution_id", inst).in("id", freshStaff.map((l) => l.staff_id!)).in("roles.name", ["Faculty", "ClassTeacher", "HOD"])) as { id: string }[]).map((x) => x.id));
      const rows: Record<string, unknown>[] = [];
      for (const l of freshStaff) {
        const phone = dir.get(l.staff_id!)?.mobile ?? ""; let queued = 0;
        if (phone) for (const channel of channels) queued += await text({ id: l.id, phone, message: words(l) }, channel);
        texted += queued;
        // teachers see the book on their own portal bell; others are reached only if a text goes out
        const reached = teachers.has(l.staff_id!) || queued > 0;
        if (reached) staffTold++; else staffMissed++;
        rows.push({ institution_id: inst, staff_id: l.staff_id, issue_id: l.id, sent_on: on, kind: i.kind, channel: teachers.has(l.staff_id!) ? "App" : queued ? "SMS" : "App", body: words(l).slice(0, 500), delivered: reached });
      }
      check(await supabaseAdmin.from("lib_staff_reminders").insert(rows).select("id"));
    }
  }
  return { reminded: msgs.length, staff: staffTold, staff_missed: staffMissed, staff_skipped: staffSkipped, already: targets.length - fresh.length - freshStaff.length, no_parent: fresh.length - msgs.length, texted };
}

type Msg = { sent_on: string; created_at: string; subject: string; body: string | null; channel: string; status: string; student_id: string | null };
const TOGETHER: Record<string, [string, string]> = { [SUBJECT.overdue]: ["Members with overdue books", "Your library book is overdue"], [SUBJECT.due]: ["Members with books due today", "Your library book is due today"] };
/** One line per kind of message a day: who it went to, and how many received it. */
export function groupMessages(rows: Msg[]) {
  const g = new Map<string, { first: Msg; sent: number; delivered: number }>();
  for (const m of rows) {
    const k = `${m.sent_on}|${m.subject}|${m.channel}`;
    const x = g.get(k) ?? { first: m, sent: 0, delivered: 0 };
    x.sent++; if (["Delivered", "Read", "Replied"].includes(m.status)) x.delivered++;
    if (m.created_at < x.first.created_at) x.first = m;
    g.set(k, x);
  }
  return [...g.entries()].map(([id, x]) => {
    const t = TOGETHER[x.first.subject];
    return { id, sent_at: x.first.created_at, to: x.sent === 1 ? (x.first.student_id ? "One parent" : "One staff member") : t?.[0] ?? `${x.sent} people`, channel: x.first.channel, message: x.sent === 1 ? x.first.body || x.first.subject : t?.[1] ?? x.first.subject, sent: x.sent, delivered: x.delivered, status: x.delivered >= x.sent ? "Delivered" : x.delivered === 0 ? "Not delivered" : "Partly delivered" };
  }).sort((a, b) => b.sent_at.localeCompare(a.sent_at));
}
export async function sentMessages(inst: string) {
  const since = new Date(Date.parse(today() + "T00:00:00Z") - 9 * 86400000).toISOString().slice(0, 10);
  const rows = check(await supabaseAdmin.from("parent_messages").select("sent_on, created_at, subject, body, channel, status, student_id").eq("institution_id", inst).eq("direction", "out").gte("sent_on", since).ilike("subject", "Library %").order("created_at", { ascending: false }).limit(20000)) as Msg[];
  const staff = (await staffReminders(inst, since)).map((x): Msg => ({ sent_on: x.sent_on, created_at: x.created_at, subject: x.kind === "due" ? SUBJECT.due : SUBJECT.overdue, body: x.body, channel: x.channel, status: x.delivered ? "Delivered" : "Held", student_id: null }));
  const items = groupMessages([...rows, ...staff]);
  const sent = items.reduce((n, x) => n + x.sent, 0); const delivered = items.reduce((n, x) => n + x.delivered, 0);
  return { items, messages: items.length, recipients: sent, delivered_pct: sent ? Math.round((delivered / sent) * 1000) / 10 : 100, not_delivered: sent - delivered };
}

// ═════════════ staff exit clearance (Library) ═════════════
export const clearanceCheck = (o: { books: number; fines: number }) => `${plural(o.books, "book")} out${o.fines ? ` · ${money(o.fines)} unpaid` : ""}`;
export async function clearance(inst: string) {
  const ex = check(await supabaseAdmin.from("hr_exits").select("id, staff_id, last_day").eq("institution_id", inst).in("status", ["Approved", "Relieved"]).order("last_day")) as { id: string; staff_id: string; last_day: string }[];
  if (!ex.length) return { items: [] };
  const [cl, dir] = await Promise.all([supabaseAdmin.from("hr_clearance").select("exit_id, state").eq("dept", "Library").in("exit_id", ex.map((x) => x.id)), directory(inst)]);
  const C = new Map((check(cl) as { exit_id: string; state: string }[]).map((x) => [x.exit_id, x.state]));
  const W = new Map(dir.items.map((x) => [x.id, x]));
  const rows = ex.filter((x) => C.has(x.id) && C.get(x.id) !== "n/a");
  const owes = await Promise.all(rows.map((x) => libraryOwed(inst, x.staff_id)));
  return { items: rows.map((x, k) => { const w = W.get(x.staff_id); return { id: x.id, staff_id: x.staff_id, name: w?.name ?? "", designation: w?.designation ?? "", last_day: x.last_day, check: clearanceCheck(owes[k]!), owes: owes[k]!.books > 0 || owes[k]!.fines > 0, state: C.get(x.id)! }; }) };
}
export async function markCleared(inst: string, profile: string, id: string) {
  const row = (await clearance(inst)).items.find((x) => x.id === id);
  if (!row) throw new HttpError(404, "Not found.");
  if (row.staff_id === profile) throw new HttpError(403, "Someone else has to clear your own exit.");
  return clearDept(inst, id, { dept: "Library" });
}

