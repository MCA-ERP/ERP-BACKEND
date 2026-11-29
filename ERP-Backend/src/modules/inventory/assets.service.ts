import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import * as iv from "../school/inv.service";
import { directory } from "../school/hr.service";
import { logMove, need130, need131, raiseExpense, ready130, ready131, releaseAsset } from "../school/inv-shared";
import { maintenance as vehicleMaintenance } from "../school/tr2.service";
import { whoAmI } from "../teacher/teacher.service";

/** The store's assets: the register, where each one is and who holds it, maintenance, repairs and service contracts. */
const uid = z.string().uuid("Invalid id.");
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-01.");
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const addDays = (d: string, n: number) => new Date(Date.parse(d + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
async function paged<T>(build: (from: number, to: number) => PromiseLike<{ data: unknown; error: { code?: string; message: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) { const r = (check((await build(from, from + 999)) as { data: T[] | null; error: { code?: string; message: string } | null }) ?? []) as T[]; out.push(...r); if (r.length < 1000) return out; }
}
/** Costs of repairs and service contracts wait for the accountant under this expense head. */
export const REPAIR_HEAD = "Repairs and maintenance";
export const REPAIR_TOPIC = "Maintenance and repairs";
export const isVehicle = (category: string) => /vehicle|bus/i.test(category);

// ═════════════ asset register ═════════════
interface Extra { id: string; serial_no: string; custodian_id: string | null; model?: string; cost?: number | null; warranty_until?: string | null; purchased_on?: string | null }
export async function assets(inst: string) {
  const more = await ready130(); const full = await ready131();
  const [a, extra, dir, sup] = await Promise.all([
    iv.assets(inst),
    more ? paged<Extra>((x, y) => supabaseAdmin.from("inv_assets").select(`id, serial_no, custodian_id${full ? ", model, cost, warranty_until, purchased_on" : ""}`).eq("institution_id", inst).order("id").range(x, y) as unknown as PromiseLike<{ data: unknown; error: null }>) : Promise.resolve([] as Extra[]),
    directory(inst),
    supabaseAdmin.from("inv_suppliers").select("id, name").eq("institution_id", inst).eq("status", "Active").order("name"),
  ]);
  const E = new Map(extra.map((x) => [x.id, x]));
  const items = a.items.map((x) => { const e = E.get(x.id); return { ...x, serial_no: e?.serial_no ?? "", custodian_id: e?.custodian_id ?? null, model: e?.model ?? "", cost: e?.cost ?? null, warranty_until: e?.warranty_until ?? null, purchased_on: e?.purchased_on ?? null }; });
  return {
    items, categories: a.categories, suppliers: check(sup) as { id: string; name: string }[],
    staff: dir.items.filter((s) => s.status === "Active").map((s) => ({ id: s.id, name: s.name, department: s.department })).sort((x, y) => x.name.localeCompare(y.name)),
    totals: { count: items.length, value: items.reduce((n, x) => n + x.book_value, 0), cost: items.reduce((n, x) => n + (x.cost ?? 0), 0), repair: items.filter((x) => x.status === "Under repair").length },
  };
}
export async function addAsset(inst: string, me: string, input: unknown) {
  await need131();
  const i = z.object({
    name: z.string().trim().min(2, "Enter the asset.").max(120), category: z.string().trim().min(1, "Choose the category.").max(60), model: z.string().trim().max(80).default(""), serial_no: z.string().trim().max(60).default(""),
    purchased_on: date, cost: z.number().int().min(0).max(100_000_000), supplier_id: uid.nullable().default(null), warranty_until: date.nullable().default(null), location: z.string().trim().max(80).default("Main store"),
  }).strict().parse(input);
  if (i.purchased_on > today()) throw new HttpError(400, "The purchase date is in the future.");
  const sup = i.supplier_id ? check(await supabaseAdmin.from("inv_suppliers").select("name").eq("id", i.supplier_id).eq("institution_id", inst).maybeSingle()) as { name: string } | null : null;
  if (i.supplier_id && !sup) throw new HttpError(404, "Supplier not found.");
  if (i.serial_no && (check(await supabaseAdmin.from("inv_assets").select("id").eq("institution_id", inst).eq("serial_no", i.serial_no).limit(1)) as unknown[]).length) throw new HttpError(409, "An asset with that serial number is already registered.");
  const location = i.location || "Main store";
  const made = (await iv.addAsset(inst, { name: i.name, category: i.category, location, custodian: "", book_value: i.cost, status: "In store" })) as unknown as { id: string; tag: string };
  check(await supabaseAdmin.from("inv_assets").update({ model: i.model, serial_no: i.serial_no, purchased_on: i.purchased_on, cost: i.cost, supplier_id: i.supplier_id, warranty_until: i.warranty_until }).eq("id", made.id).eq("institution_id", inst).select("id"));
  await logMove(inst, made.id, sup?.name ?? "Donated / other", location, (await whoAmI(inst, me)).name);
  return made;
}

// ═════════════ allocation: rooms, custodians and every move ═════════════
/** Moves an asset to a room (and a custodian), or takes it back into the store. */
export async function allocate(inst: string, me: string, id: string, input: unknown) {
  const i = z.object({ staff_id: uid.nullable().default(null), location: z.string().trim().max(80).default(""), to_store: z.boolean().default(false) }).strict().parse(input);
  const a = check(await supabaseAdmin.from("inv_assets").select("id, status, location, custodian").eq("id", id).eq("institution_id", inst).maybeSingle()) as { id: string; status: string; location: string; custodian: string } | null;
  if (!a) throw new HttpError(404, "Asset not found.");
  const by = (await whoAmI(inst, me)).name;
  if (i.to_store) {
    if (a.status === "Under repair") throw new HttpError(409, "That asset is under repair.");
    await iv.updateAsset(inst, id, { custodian: "", location: i.location || "Main store", status: "In store" }, by);
    return { ok: true };
  }
  let who: { id: string; name: string; department: string } | undefined;
  if (i.staff_id) {
    who = (await directory(inst)).items.find((s) => s.id === i.staff_id && s.status === "Active");
    if (!who) throw new HttpError(404, "Staff member not found.");
    if (a.status === "Under repair" && who.name !== a.custodian) throw new HttpError(409, "That asset is under repair; it cannot be handed to someone else yet.");
    const leaving = check(await supabaseAdmin.from("hr_exits").select("id").eq("institution_id", inst).eq("staff_id", who.id).eq("status", "Approved").limit(1)) as unknown[];
    if (leaving.length) throw new HttpError(409, `${who.name} is leaving the school, so nothing more can be allocated to them.`);
  }
  const location = i.location || who?.department || "";
  if (!location) throw new HttpError(400, "Enter the room or location.");
  await iv.updateAsset(inst, id, { custodian: who?.name ?? "", location, ...(a.status === "Under repair" ? {} : { status: "In use" }) }, by);
  if (who && (await ready130())) check(await supabaseAdmin.from("inv_assets").update({ custodian_id: who.id }).eq("id", id).eq("institution_id", inst).select("id"));
  return { ok: true };
}
export async function moveHistory(inst: string) {
  if (!(await ready131())) return { tracking: false, items: [] };
  const r = check(await supabaseAdmin.from("inv_asset_moves").select("id, moved_on, from_place, to_place, by_name, a:asset_id(tag, name)").eq("institution_id", inst).order("moved_on", { ascending: false }).order("created_at", { ascending: false }).limit(1000)) as unknown as { id: string; moved_on: string; from_place: string; to_place: string; by_name: string; a: { tag: string; name: string } | { tag: string; name: string }[] | null }[];
  return { tracking: true, items: r.map((x) => { const a = Array.isArray(x.a) ? x.a[0] : x.a; return { id: x.id, date: x.moved_on, asset: a ? `${a.name} ${a.tag}` : "", from: x.from_place, to: x.to_place, by: x.by_name }; }) };
}

// ═════════════ maintenance: the schedule and repair requests ═════════════
export interface Repair {
  id: string; source: "Store" | "Help desk" | "Transport"; code: string; asset: string; location: string; details: string; due: string; raised_by: string; priority: "Urgent" | "Normal"; vendor: string; status: "Open" | "In progress" | "Resolved"; cost: number | null; done_on: string | null;
}
export const serviceState = (due: string, on: string) => (due < on ? "Overdue" : due <= addDays(on, 7) ? "Due soon" : "Scheduled");
export function repairTotals(repairs: Pick<Repair, "status" | "cost" | "done_on">[], on: string) {
  return {
    open: repairs.filter((r) => r.status === "Open").length, progress: repairs.filter((r) => r.status === "In progress").length,
    resolved: repairs.filter((r) => r.status === "Resolved" && (r.done_on ?? "").startsWith(on.slice(0, 7))).length,
    cost: repairs.filter((r) => r.status === "Resolved").reduce((n, r) => n + (r.cost ?? 0), 0),
  };
}
export async function upkeep(inst: string) {
  const more = await ready130(); const full = await ready131(); const now = today();
  type M = { id: string; kind: string; job: string; asset: string; vendor: string; every: string; next_due: string; status: string; location?: string; details?: string; ticket_id?: string | null; done_on?: string | null; code?: string; priority?: "Urgent" | "Normal"; raised_by?: string; raised_on?: string; cost?: number | null; last_done?: string | null; a?: { tag: string } | { tag: string }[] | null };
  const cols = "id, kind, job, asset, vendor, every, next_due, status" + (more ? ", location, details, ticket_id, done_on" : "") + (full ? ", code, priority, raised_by, raised_on, cost, last_done, a:asset_id(tag)" : "");
  const [M, tickets, tr] = await Promise.all([
    paged<M>((x, y) => supabaseAdmin.from("inv_maintenance").select(cols).eq("institution_id", inst).order("id").range(x, y) as unknown as PromiseLike<{ data: unknown; error: null }>),
    supabaseAdmin.from("hd_tickets").select("id, code, subject, details, raised_by_name, priority, status, created_at").eq("institution_id", inst).eq("category", REPAIR_TOPIC).neq("status", "Resolved").order("created_at", { ascending: false }).limit(200),
    vehicleMaintenance(inst),
  ]);
  const taken = new Set(M.map((x) => x.ticket_id).filter(Boolean));
  const repairs: Repair[] = [
    ...M.filter((x) => x.kind === "Repairs").map((x): Repair => { const tag = (Array.isArray(x.a) ? x.a[0] : x.a)?.tag ?? ""; return { id: x.id, source: "Store", code: x.code ?? "", asset: x.asset || x.job, location: [x.location, tag].filter(Boolean).join(" · "), details: x.details || x.job, due: x.raised_on ?? x.next_due, raised_by: x.raised_by ?? "", priority: x.priority ?? "Normal", vendor: x.vendor, status: x.status === "Done" ? "Resolved" : x.status === "In progress" ? "In progress" : "Open", cost: x.cost ?? null, done_on: x.done_on ?? null }; }),
    ...(check(tickets) as { id: string; code: string; subject: string; details: string | null; raised_by_name: string; priority: string; status: string; created_at: string }[]).filter((x) => !taken.has(x.id)).map((x): Repair => ({ id: x.id, source: "Help desk", code: x.code, asset: x.subject, location: "Help desk", details: x.details ?? "", due: x.created_at.slice(0, 10), raised_by: x.raised_by_name, priority: x.priority === "High" ? "Urgent" : "Normal", vendor: "", status: "Open", cost: null, done_on: null })),
    ...tr.items.filter((x) => x.mtype === "Repairs").map((x): Repair => ({ id: x.id, source: "Transport", code: "Transport", asset: x.vehicle, location: "Transport", details: x.details, due: x.due_on, raised_by: "", priority: "Normal", vendor: x.vendor || "Transport team", status: x.status === "Done" ? "Resolved" : x.status === "In progress" ? "In progress" : "Open", cost: x.status === "Done" ? null : x.cost || null, done_on: null })),
  ].sort((a, b) => Number(a.status === "Resolved") - Number(b.status === "Resolved") || b.due.localeCompare(a.due));
  const services = [
    ...M.filter((x) => x.kind === "Service schedule" && x.status !== "Done").map((x) => ({ id: x.id, source: "Store", job: x.job, asset: x.asset, vendor: x.vendor, every: x.every, last_done: x.last_done ?? null, due: x.next_due, status: serviceState(x.next_due, now) })),
    ...tr.items.filter((x) => x.mtype !== "Repairs" && x.status !== "Done").map((x) => ({ id: x.id, source: "Transport", job: x.details || x.mtype, asset: x.vehicle, vendor: x.vendor || "Transport team", every: "", last_done: null as string | null, due: x.due_on, status: serviceState(x.due_on, now) })),
  ].sort((a, b) => a.due.localeCompare(b.due));
  // the buses' repairs are Transport's own costs, so they are not counted here
  return { repairs: repairs.slice(0, 500), services, totals: repairTotals(repairs.filter((r) => r.source !== "Transport"), now) };
}
export async function addService(inst: string, input: unknown) {
  const i = z.object({ job: z.string().trim().min(2, "Enter the job.").max(120), asset: z.string().trim().max(120).default(""), vendor: z.string().trim().max(100).default(""), every: z.enum(["", "Month", "3 months", "6 months", "Year"]).default(""), next_due: date }).strict().parse(input);
  return iv.addUpkeep(inst, { kind: "Service schedule", ...i });
}
export async function finishService(inst: string, id: string) {
  const m = check(await supabaseAdmin.from("inv_maintenance").select("status, kind").eq("id", id).eq("institution_id", inst).maybeSingle()) as { status: string; kind: string } | null;
  if (!m || m.kind !== "Service schedule") throw new HttpError(404, "Not found."); if (m.status === "Done") throw new HttpError(409, "That job is already done.");
  return iv.finishUpkeep(inst, id);
}
/** An asset with an open repair is under repair until the repair is closed. */
async function holdAsset(inst: string, assetId: string | null | undefined) {
  if (assetId) check(await supabaseAdmin.from("inv_assets").update({ status: "Under repair" }).eq("id", assetId).eq("institution_id", inst).select("id"));
}
export async function addRepair(inst: string, me: string, input: unknown) {
  await need131();
  const i = z.object({ asset_id: uid.nullable().default(null), asset: z.string().trim().max(120).default(""), location: z.string().trim().max(80).default(""), details: z.string().trim().min(3, "Describe the problem.").max(300), priority: z.enum(["Urgent", "Normal"]).default("Normal") }).strict().parse(input);
  const a = i.asset_id ? check(await supabaseAdmin.from("inv_assets").select("name, location").eq("id", i.asset_id).eq("institution_id", inst).maybeSingle()) as { name: string; location: string } | null : null;
  if (i.asset_id && !a) throw new HttpError(404, "Asset not found.");
  const name = a?.name ?? i.asset;
  if (name.length < 2) throw new HttpError(400, "Say what needs repair.");
  const who = await whoAmI(inst, me);
  return check(await supabaseAdmin.from("inv_maintenance").insert({ institution_id: inst, kind: "Repairs", job: i.details.slice(0, 120), asset: name, location: i.location || a?.location || "", details: i.details, vendor: "", next_due: today(), status: "Open", priority: i.priority, raised_by: who.name, raised_on: today(), asset_id: i.asset_id }).select("id, code").single());
}
const vendorIn = z.object({ vendor: z.string().trim().min(2, "Say who will repair it.").max(100) }).strict();
export async function assignRepair(inst: string, id: string, input: unknown) {
  await need130();
  const { vendor } = vendorIn.parse(input);
  const r = check(await supabaseAdmin.from("inv_maintenance").update({ status: "In progress", vendor }).eq("id", id).eq("institution_id", inst).eq("kind", "Repairs").eq("status", "Open").select((await ready131()) ? "id, asset_id" : "id")) as unknown as { asset_id?: string | null }[];
  if (!r.length) throw new HttpError(409, "That repair is not waiting to be assigned.");
  await holdAsset(inst, r[0]!.asset_id);
  return { ok: true };
}
/** A repair asked for at the help desk becomes a store repair; the person who asked sees it is in progress. */
export async function takeTicket(inst: string, me: string, id: string, input: unknown) {
  await need131();
  const { vendor } = vendorIn.parse(input);
  const t = check(await supabaseAdmin.from("hd_tickets").select("id, code, subject, details, status, priority, first_reply_at, raised_by_name, created_at").eq("id", id).eq("institution_id", inst).eq("category", REPAIR_TOPIC).maybeSingle()) as { id: string; code: string; subject: string; details: string | null; status: string; priority: string; first_reply_at: string | null; raised_by_name: string; created_at: string } | null;
  if (!t) throw new HttpError(404, "Request not found.");
  if (t.status === "Resolved") throw new HttpError(409, "That request is already resolved.");
  const made = await supabaseAdmin.from("inv_maintenance").insert({ institution_id: inst, kind: "Repairs", job: t.subject.slice(0, 120), asset: t.subject.slice(0, 120), location: t.code, details: (t.details || t.subject).slice(0, 300), vendor, next_due: addDays(today(), 2), status: "In progress", ticket_id: t.id, priority: t.priority === "High" ? "Urgent" : "Normal", raised_by: t.raised_by_name.slice(0, 120), raised_on: t.created_at.slice(0, 10) }).select("id").single();
  if (made.error?.code === "23505") throw new HttpError(409, "That request is already being worked on.");
  const row = check(made) as { id: string };
  check(await supabaseAdmin.from("hd_tickets").update({ status: "In progress", assigned_name: vendor, first_reply_at: t.first_reply_at ?? new Date().toISOString() }).eq("id", id).eq("institution_id", inst).select("id"));
  return row;
}
/** Closing a repair records what it cost; a cost goes to Fee & Finance to be paid. */
export async function closeRepair(inst: string, me: string, id: string, input: unknown) {
  await need131();
  const { cost } = z.object({ cost: z.number().int().min(0).max(10_000_000) }).strict().parse(input);
  const won = check(await supabaseAdmin.from("inv_maintenance").update({ status: "Done", done_on: today(), cost }).eq("id", id).eq("institution_id", inst).eq("kind", "Repairs").in("status", ["Open", "In progress", "Scheduled"]).select("id, code, vendor, asset_id, ticket_id")) as { id: string; code: string; vendor: string; asset_id: string | null; ticket_id: string | null }[];
  if (!won.length) throw new HttpError(409, "That repair is already closed.");
  const r = won[0]!;
  if (r.ticket_id) check(await supabaseAdmin.from("hd_tickets").update({ status: "Resolved", resolved_at: new Date().toISOString() }).eq("id", r.ticket_id).eq("institution_id", inst).select("id"));
  await releaseAsset(inst, r.asset_id);
  // the repair is closed either way; a bill that cannot be raised is reported
  const billed = cost > 0 ? await raiseExpense(inst, r.code, r.vendor || "Repair vendor", cost, me, REPAIR_HEAD).then(() => true, (e) => { console.error("Repair bill failed:", r.code, e instanceof Error ? e.message : e); return false; }) : false;
  return { code: r.code, billed };
}

// ═════════════ annual maintenance contracts ═════════════
export const contractState = (c: { starts_on: string; ends_on: string; renewed: boolean }, on: string) => (c.renewed ? "Renewed" : c.ends_on < on ? "Expired" : c.ends_on <= addDays(on, 60) ? "Expiring" : c.starts_on > on ? "Upcoming" : "Active");
interface Contract { id: string; code: string; vendor: string; covers: string; starts_on: string; ends_on: string; value: number; renewed: boolean }
export async function contracts(inst: string) {
  if (!(await ready131())) return { tracking: false, items: [] as (Contract & { status: string })[] };
  const r = check(await supabaseAdmin.from("inv_contracts").select("id, code, vendor, covers, starts_on, ends_on, value, renewed").eq("institution_id", inst).order("ends_on", { ascending: false }).limit(500)) as Contract[];
  const on = today();
  return { tracking: true, items: r.map((c) => ({ ...c, status: contractState(c, on) })).sort((a, b) => Number(a.status === "Renewed") - Number(b.status === "Renewed") || a.code.localeCompare(b.code, undefined, { numeric: true })) };
}
const contractIn = z.object({ vendor: z.string().trim().min(2, "Enter the vendor.").max(120), covers: z.string().trim().min(2, "Say what it covers.").max(200), starts_on: date, ends_on: date, value: z.number().int().min(0).max(100_000_000), send_bill: z.boolean().default(true) }).strict();
async function insertContract(inst: string, me: string, i: z.infer<typeof contractIn>) {
  if (i.ends_on < i.starts_on) throw new HttpError(400, "The end date is before the start date.");
  const { send_bill, ...row } = i;
  const c = check(await supabaseAdmin.from("inv_contracts").insert({ institution_id: inst, ...row, created_by: me }).select("id, code").single()) as { id: string; code: string };
  const billed = send_bill && i.value > 0 ? await raiseExpense(inst, c.code, i.vendor, i.value, me, REPAIR_HEAD).then(() => true, (e) => { console.error("Contract bill failed:", c.code, e instanceof Error ? e.message : e); return false; }) : false;
  return { id: c.id, code: c.code, billed };
}
export async function addContract(inst: string, me: string, input: unknown) { await need131(); return insertContract(inst, me, contractIn.parse(input)); }
/** A renewal is a new contract from the day after the old one ends; the old one is marked renewed, once. */
export async function renewContract(inst: string, me: string, id: string, input: unknown) {
  await need131();
  const i = z.object({ ends_on: date, value: z.number().int().min(0).max(100_000_000), send_bill: z.boolean().default(true) }).strict().parse(input);
  const c = check(await supabaseAdmin.from("inv_contracts").select("vendor, covers, ends_on").eq("id", id).eq("institution_id", inst).maybeSingle()) as { vendor: string; covers: string; ends_on: string } | null;
  if (!c) throw new HttpError(404, "Contract not found.");
  const starts_on = addDays(c.ends_on, 1);
  if (i.ends_on < starts_on) throw new HttpError(400, "Choose an end date after the current contract ends.");
  const won = check(await supabaseAdmin.from("inv_contracts").update({ renewed: true }).eq("id", id).eq("institution_id", inst).eq("renewed", false).select("id")) as unknown[];
  if (!won.length) throw new HttpError(409, "That contract is already renewed.");
  try { return await insertContract(inst, me, { vendor: c.vendor, covers: c.covers, starts_on, ...i }); }
  catch (e) { check(await supabaseAdmin.from("inv_contracts").update({ renewed: false }).eq("id", id).eq("institution_id", inst).select("id")); throw e; }
}
