import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import * as lib from "../school/lib.service";

/** The reads every part of the Library portal starts from. */
export const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
/** Every row of a school's table, a thousand at a time. */
export async function all<T>(table: string, columns: string, inst: string): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) { const r = check(await supabaseAdmin.from(table).select(columns).eq("institution_id", inst).order("id").range(from, from + 999)) as unknown as T[]; out.push(...r); if (r.length < 1000) return out; }
}
export interface Book { id: string; book_no: string; title: string; author: string; category: string; publisher: string; copies: number; available: number; price: number; isbn?: string; pub_year?: number | null }
export interface Copy { id: string; book_id: string; accession_no: string; barcode: string; shelf: string; call_no: string; status: string }
export async function books(inst: string) { return all<Book>("lib_books", "id, book_no, title, author, category, publisher, copies, available, price" + ((await lib.ready128()) ? ", isbn, pub_year" : ""), inst); }
export const copyRows = (inst: string) => all<Copy>("lib_copies", "id, book_id, accession_no, barcode, shelf, call_no, status", inst);
