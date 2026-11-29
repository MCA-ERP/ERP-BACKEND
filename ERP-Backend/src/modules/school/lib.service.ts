import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";

/** Library: categories, publishers, authors and book copies. Titles and copies are counted from the books, never typed. */
const uid = z.string().uuid();
const lc = (s: string) => s.trim().toLowerCase();
type Book = { id: string; title: string; author: string; category: string; publisher: string; copies: number; available: number };
async function allBooks(inst: string) { return check(await supabaseAdmin.from("lib_books").select("id, title, author, category, publisher, copies, available").eq("institution_id", inst).limit(20000)) as Book[]; }
const dup = async (table: string, inst: string, col: string, v: string) => { if ((check(await supabaseAdmin.from(table).select("id").eq("institution_id", inst).ilike(col, v)) as unknown[]).length) throw new HttpError(409, "That already exists."); };
const toggle = async (table: string, inst: string, id: string, input: unknown) => {
  const { status } = z.object({ status: z.enum(["Active", "Inactive"]) }).strict().parse(input);
  const r = check(await supabaseAdmin.from(table).update({ status }).eq("id", id).eq("institution_id", inst).select("id")) as unknown[]; if (!r.length) throw new HttpError(404, "Not found."); return { ok: true };
};

/** Columns and copy conditions added for the Library portal. Until migration 128 is applied the older screens still work. */
export const NEEDS_128 = "This needs a database update (migration 128) that has not been applied yet.";
let upgraded = false;
export async function ready128() { if (!upgraded) upgraded = !(await supabaseAdmin.from("lib_copies").select("source").limit(1)).error; return upgraded; }
export async function need128() { if (!(await ready128())) throw new HttpError(409, NEEDS_128); }

/** The next category code of a school: C01, C02, … */
export const nextCategoryCode = (codes: string[]) => `C${String(Math.max(0, ...codes.map((c) => Number(c.replace(/\D/g, "")) || 0)) + 1).padStart(2, "0")}`;
export async function categoryCodes(inst: string) { return (check(await supabaseAdmin.from("lib_categories").select("code").eq("institution_id", inst).limit(2000)) as { code: string }[]).map((x) => x.code); }

// ═════════════ categories ═════════════
export async function categories(inst: string) {
  const [c, b] = await Promise.all([supabaseAdmin.from("lib_categories").select("id, name, shelf, status").eq("institution_id", inst).order("name"), allBooks(inst)]);
  return { items: (check(c) as { id: string; name: string; shelf: string; status: string }[]).map((x) => { const bs = b.filter((y) => lc(y.category) === lc(x.name)); return { ...x, titles: bs.length, copies: bs.reduce((n, y) => n + y.copies, 0) }; }) };
}
export async function addCategory(inst: string, input: unknown) {
  const i = z.object({ name: z.string().trim().min(2, "Enter the category.").max(80), shelf: z.string().trim().max(30).optional() }).strict().parse(input);
  await dup("lib_categories", inst, "name", i.name);
  const code = (await ready128()) ? { code: nextCategoryCode(await categoryCodes(inst)) } : {};
  return check(await supabaseAdmin.from("lib_categories").insert({ institution_id: inst, name: i.name, shelf: i.shelf ?? "", ...code }).select("id").single());
}
export const setCategory = (inst: string, id: string, input: unknown) => toggle("lib_categories", inst, id, input);
export async function categoriesFromBooks(inst: string) {
  const [have, b] = await Promise.all([categories(inst), allBooks(inst)]); const H = new Set(have.items.map((x) => lc(x.name)));
  const names = [...new Set(b.map((x) => x.category.trim()).filter((x) => x && !H.has(lc(x))))];
  const codes = names.length && (await ready128()) ? await categoryCodes(inst) : null;
  if (names.length) check(await supabaseAdmin.from("lib_categories").insert(names.map((name) => { if (!codes) return { institution_id: inst, name }; const code = nextCategoryCode(codes); codes.push(code); return { institution_id: inst, name, code }; })).select("id")); return { added: names.length };
}

// ═════════════ publishers ═════════════
export async function publishers(inst: string) {
  const [p, b] = await Promise.all([supabaseAdmin.from("lib_publishers").select("id, name, city, contact, status").eq("institution_id", inst).order("name"), allBooks(inst)]);
  return { items: (check(p) as { id: string; name: string; city: string; contact: string; status: string }[]).map((x) => ({ ...x, titles: b.filter((y) => lc(y.publisher) === lc(x.name)).length })) };
}
export async function addPublisher(inst: string, input: unknown) {
  const i = z.object({ name: z.string().trim().min(2, "Enter the publisher.").max(80), city: z.string().trim().max(60).optional(), contact: z.string().trim().max(60).optional() }).strict().parse(input);
  await dup("lib_publishers", inst, "name", i.name);
  return check(await supabaseAdmin.from("lib_publishers").insert({ institution_id: inst, name: i.name, city: i.city ?? "", contact: i.contact ?? "" }).select("id").single());
}
export const setPublisher = (inst: string, id: string, input: unknown) => toggle("lib_publishers", inst, id, input);
export async function publishersFromBooks(inst: string) {
  const [have, b] = await Promise.all([publishers(inst), allBooks(inst)]); const H = new Set(have.items.map((x) => lc(x.name)));
  const names = [...new Set(b.map((x) => x.publisher.trim()).filter((x) => x && !H.has(lc(x))))];
  if (names.length) check(await supabaseAdmin.from("lib_publishers").insert(names.map((name) => ({ institution_id: inst, name }))).select("id")); return { added: names.length };
}

// ═════════════ authors ═════════════
export async function authors(inst: string) {
  const [a, b] = await Promise.all([supabaseAdmin.from("lib_authors").select("id, name, status").eq("institution_id", inst).order("name"), allBooks(inst)]);
  return { items: (check(a) as { id: string; name: string; status: string }[]).map((x) => { const bs = b.filter((y) => lc(y.author) === lc(x.name)); const top = [...bs].sort((p, q) => (q.copies - q.available) - (p.copies - p.available))[0]; return { ...x, titles: bs.length, most_issued: top && top.copies - top.available > 0 ? top.title : "—" }; }) };
}
export async function addAuthor(inst: string, input: unknown) {
  const i = z.object({ name: z.string().trim().min(2, "Enter the author.").max(120) }).strict().parse(input);
  await dup("lib_authors", inst, "name", i.name);
  return check(await supabaseAdmin.from("lib_authors").insert({ institution_id: inst, name: i.name }).select("id").single());
}
export const setAuthor = (inst: string, id: string, input: unknown) => toggle("lib_authors", inst, id, input);
export async function authorsFromBooks(inst: string) {
  const [have, b] = await Promise.all([authors(inst), allBooks(inst)]); const H = new Set(have.items.map((x) => lc(x.name)));
  const names = [...new Set(b.map((x) => x.author.trim()).filter((x) => x && !H.has(lc(x))))];
  if (names.length) check(await supabaseAdmin.from("lib_authors").insert(names.map((name) => ({ institution_id: inst, name }))).select("id")); return { added: names.length };
}

// ═════════════ copies ═════════════
/** A school's accession numbers run on from its highest one; a new school starts at 10001. */
export const nextAccessionAfter = (numbers: string[]) => numbers.reduce((n, x) => Math.max(n, Number(x) || 0), 10000) + 1;
export async function nextAccession(inst: string) {
  const out: string[] = [];
  for (let from = 0; ; from += 1000) { const r = check(await supabaseAdmin.from("lib_copies").select("accession_no").eq("institution_id", inst).order("id").range(from, from + 999)) as { accession_no: string }[]; out.push(...r.map((x) => x.accession_no)); if (r.length < 1000) break; }
  return nextAccessionAfter(out);
}
/** Adds copies of a book with the school's next accession numbers and their barcodes. */
export async function insertCopies(inst: string, bookId: string, count: number, extra: Record<string, unknown>) {
  for (let attempt = 0; ; attempt++) {
    const first = await nextAccession(inst);
    const rows = Array.from({ length: count }, (_, k) => ({ institution_id: inst, book_id: bookId, accession_no: String(first + k), barcode: `BG${first + k}`, ...extra }));
    const r = await supabaseAdmin.from("lib_copies").insert(rows).select("id, accession_no");
    // if someone else took the numbers at the same moment, take the next ones
    if (r.error?.code === "23505" && attempt < 2) continue;
    return (check(r) as { id: string; accession_no: string }[]).sort((a, b) => Number(a.accession_no) - Number(b.accession_no));
  }
}
/** How a book's counts move when one of its copies changes condition: a lost copy is no longer held, only an available one is on the shelf. */
export const countChange = (from: string, to: string) => ({ copies: Number(to !== "Lost") - Number(from !== "Lost"), available: Number(to === "Available") - Number(from === "Available") });
export async function adjustBook(inst: string, bookId: string, change: { copies: number; available: number }) {
  if (!change.copies && !change.available) return;
  const b = check(await supabaseAdmin.from("lib_books").select("copies, available").eq("id", bookId).eq("institution_id", inst).single()) as { copies: number; available: number };
  const copies = Math.max(0, b.copies + change.copies);
  check(await supabaseAdmin.from("lib_books").update({ copies, available: Math.max(0, Math.min(copies, b.available + change.available)) }).eq("id", bookId).eq("institution_id", inst).select("id"));
}
export async function copies(inst: string) {
  const [c, b] = await Promise.all([supabaseAdmin.from("lib_copies").select("id, book_id, accession_no, barcode, shelf, call_no, status").eq("institution_id", inst).limit(20000), allBooks(inst)]);
  return { books: b.map((x) => ({ id: x.id, title: x.title })), items: (check(c) as { id: string; book_id: string; accession_no: string; barcode: string; shelf: string; call_no: string; status: string }[]).map((x) => ({ ...x, title: b.find((y) => y.id === x.book_id)?.title ?? "" })).sort((p, q) => Number(q.accession_no) - Number(p.accession_no)) };
}
export async function addCopies(inst: string, input: unknown) {
  const i = z.object({ book_id: uid, count: z.number().int().min(1).max(100), shelf: z.string().trim().max(30).optional(), call_no: z.string().trim().max(40).optional() }).strict().parse(input);
  const b = check(await supabaseAdmin.from("lib_books").select("copies, available").eq("id", i.book_id).eq("institution_id", inst).maybeSingle()) as { copies: number; available: number } | null;
  if (!b) throw new HttpError(404, "Book not found.");
  const have = check(await supabaseAdmin.from("lib_copies").select("status").eq("book_id", i.book_id).eq("institution_id", inst)) as { status: string }[];
  const rows = await insertCopies(inst, i.book_id, i.count, { shelf: i.shelf ?? "", call_no: i.call_no ?? "" });
  // copies already counted on the book but never given an accession number are kept, so the total only grows
  const total = Math.max(b.copies, have.filter((x) => x.status !== "Lost").length) + i.count;
  check(await supabaseAdmin.from("lib_books").update({ copies: total, available: Math.min(total, b.available + i.count) }).eq("id", i.book_id).eq("institution_id", inst).select("id"));
  return { added: rows.length, first: rows[0]?.accession_no };
}
export async function setCopy(inst: string, id: string, input: unknown) {
  const i = z.object({ status: z.enum(["Available", "Issued", "Reference only", "Damaged", "Lost"]).optional(), shelf: z.string().trim().max(30).optional(), call_no: z.string().trim().max(40).optional() }).strict().parse(input);
  const c = check(await supabaseAdmin.from("lib_copies").select("id, book_id, status").eq("id", id).eq("institution_id", inst).maybeSingle()) as { id: string; book_id: string; status: string } | null; if (!c) throw new HttpError(404, "Not found.");
  const moved = !!i.status && i.status !== c.status;
  if (moved && !["Available", "Issued"].includes(i.status!)) await need128();
  // a book that is out with a member changes through Return or Mark lost, so the loan is closed with it
  if (moved && (check(await supabaseAdmin.from("lib_issues").select("id").eq("institution_id", inst).eq("copy_id", id).eq("status", "Issued").limit(1)) as unknown[]).length) throw new HttpError(409, "That copy is out with a member. Return it or mark it lost first.");
  check(await supabaseAdmin.from("lib_copies").update(i).eq("id", id).eq("institution_id", inst).select("id"));
  if (moved) await adjustBook(inst, c.book_id, countChange(c.status, i.status!));
  return { ok: true };
}
