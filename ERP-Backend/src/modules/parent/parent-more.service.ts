import { randomUUID } from "node:crypto";
import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { createOrder, razorpayConfigured, verifyCheckoutSignature } from "../../lib/razorpay";
import { addConcession, feeSettings, schedule } from "../school/fees.service";
import { getAttSettings } from "../school/timetable.service";
import { moveStock, ready130, ready131 } from "../school/inv-shared";
import { parentCollect } from "../school/store-money";
import { one } from "../teacher/teacher.service";
import { childOf, family, today, type Child } from "./parent-core";
import { checkUploadLimits } from "../../lib/private-files";

/**
 * The Parent portal's subjects, attendance comparison, live arrivals, fee structure, school store and concession pages.
 * As everywhere in this portal, the child is checked against the signed-in parent's own children before anything is read
 * or written, and amounts are worked out here, never taken from the browser.
 */
const uid = z.string().uuid("Invalid id.");
const round1 = (n: number) => Math.round(n * 10) / 10;
/** A table or column that migration 124 adds is not there yet. */
const notThere = (e: { code?: string } | null | undefined) => !!e && ["42P01", "42703", "PGRST204", "PGRST205"].includes(e.code ?? "");
const NOT_ON = "This is not switched on for your school yet. Please contact the school office.";

// ═════════════ holistic card: the parent's own observation ═════════════
export async function saveObservation(inst: string, me: string, input: unknown) {
  const i = z.object({ student_id: uid, term: z.enum(["Term 1", "Term 2"]), note: z.string().trim().max(1000) }).strict().parse(input);
  const { child } = await childOf(inst, me, i.student_id);
  // only a card the class teacher has already made can be written on
  const r = await supabaseAdmin.from("holistic_cards").update({ parent_note: i.note }).eq("institution_id", inst).eq("student_id", child.id).eq("term", i.term).select("student_id");
  if (notThere(r.error)) throw new HttpError(503, NOT_ON);
  if (!(check(r) as unknown[]).length) throw new HttpError(404, "The class teacher has not filled in that term's card yet.");
  return { ok: true };
}

// ═════════════ subjects this year ═════════════
export async function subjects(inst: string, me: string) {
  const fam = await family(inst, me);
  const school = check(await supabaseAdmin.from("institutions").select("name, board").eq("id", inst).maybeSingle()) as { name: string; board: string | null } | null;
  const grades = [...new Set(fam.children.map((c) => c.grade_id).filter(Boolean))];
  type Row = { grade_id: string; is_mandatory: boolean; subjects: { name: string; category: string | null; subject_type: string | null; institution_id: string; is_active: boolean } | { name: string; category: string | null; subject_type: string | null; institution_id: string; is_active: boolean }[] | null };
  const rows = (grades.length ? check(await supabaseAdmin.from("grade_subjects").select("grade_id, is_mandatory, subjects:subject_id(name, category, subject_type, institution_id, is_active)").in("grade_id", grades)) : []) as unknown as Row[];
  return {
    school: school?.name ?? "", board: school?.board ?? "",
    children: fam.children.map((c) => ({
      id: c.id, name: c.name, class_label: c.class_label, grade: c.grade_name,
      subjects: rows.filter((r) => r.grade_id === c.grade_id).map((r) => ({ r, s: one(r.subjects) })).filter((x) => x.s && x.s.institution_id === inst && x.s.is_active)
        .map(({ r, s }) => ({ name: s!.name, type: r.is_mandatory ? "Compulsory" : "Optional", covers: [s!.category, s!.subject_type].filter(Boolean).join(" · ") })).sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name)),
    })),
  };
}

// ═════════════ attendance: compared with the class and the school ═════════════
async function share(inst: string, from: string, sectionId?: string) {
  const base = () => { let q = supabaseAdmin.from("attendance_records").select("student_id", { count: "exact", head: true }).eq("institution_id", inst).gte("att_date", from); if (sectionId) q = q.eq("section_id", sectionId); return q; };
  const [all, came] = await Promise.all([base(), base().in("status", ["P", "L", "H"])]);
  check(all); check(came);
  return all.count ? round1(((came.count ?? 0) / all.count) * 100) : null;
}
export async function attendanceCompare(inst: string, child: Child) {
  const y = check(await supabaseAdmin.from("academic_years").select("start_date").eq("institution_id", inst).eq("is_current", true).maybeSingle()) as { start_date: string } | null;
  const from = y?.start_date ?? `${today().slice(0, 4)}-01-01`;
  const [cls, school, set] = await Promise.all([child.section_id ? share(inst, from, child.section_id) : Promise.resolve(null), share(inst, from), getAttSettings(inst)]);
  return { min_required: set.min_exam, class_average: cls, school_average: school };
}

// ═════════════ live arrival alerts ═════════════
export const ALERTS = [
  ["bus_board", "Boarded the bus"], ["entered", "Entered school"], ["class", "Marked present in class"], ["late", "Not at school by 8:15 am"],
  ["left", "Left school"], ["bus_drop", "Got off the bus"], ["safety", "Tapped the bus but not the gate (safety)"],
] as const;
type Pref = { app: boolean; sms: boolean };
const defaults = (): Record<string, Pref> => Object.fromEntries(ALERTS.map(([k]) => [k, { app: !["class"].includes(k), sms: ["bus_board", "late", "bus_drop", "safety"].includes(k) }]));
const clock = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" });

export async function arrivals(inst: string, me: string, studentId?: unknown) {
  const { child } = await childOf(inst, me, studentId);
  const day = today();
  const from = new Date(`${day}T00:00:00+05:30`).toISOString();
  const to = new Date(Date.parse(from) + 86400000).toISOString();
  const [scans, bus, mark, pref] = await Promise.all([
    supabaseAdmin.from("scans").select("scanned_at, how, direction, result, rfid_devices:device_id(label, location, mode)").eq("institution_id", inst).eq("student_id", child.id).eq("result", "OK").gte("scanned_at", from).lt("scanned_at", to).order("scanned_at").limit(100),
    supabaseAdmin.from("tr_boardings").select("ttype, status, at, note").eq("institution_id", inst).eq("student_id", child.id).eq("trip_on", day).order("at").limit(20),
    supabaseAdmin.from("attendance_records").select("status, updated_at").eq("institution_id", inst).eq("student_id", child.id).eq("att_date", day).maybeSingle(),
    supabaseAdmin.from("parent_alert_prefs").select("prefs").eq("institution_id", inst).eq("student_id", child.id).eq("profile_id", me).maybeSingle(),
  ]);
  type Dev = { label: string; location: string; mode: string };
  const events: { at: string; time: string; title: string; where: string }[] = [];
  for (const s of (check(scans) ?? []) as unknown as { scanned_at: string; how: string; direction: string; rfid_devices: Dev | Dev[] | null }[]) {
    const d = one(s.rfid_devices);
    const onBus = d?.mode === "Board / drop";
    events.push({ at: s.scanned_at, time: clock(s.scanned_at), title: onBus ? (s.direction === "In" ? "Boarded the bus" : "Got off the bus") : s.direction === "In" ? "Entered school" : "Left school", where: [d?.location, d?.label, s.how].filter(Boolean).join(" · ") });
  }
  for (const b of (check(bus) ?? []) as { ttype: string; status: string; at: string; note: string | null }[]) events.push({ at: b.at, time: clock(b.at), title: `${b.status} · ${b.ttype.toLowerCase()} trip`, where: b.note ?? "Bus attendance" });
  const m = check(mark) as { status: string; updated_at: string | null } | null;
  if (m) { const at = m.updated_at ?? `${day}T00:00:00+05:30`; events.push({ at, time: m.updated_at ? clock(at) : "", title: m.status === "A" ? "Marked absent in class" : m.status === "V" ? "On leave today" : m.status === "L" ? "Marked late in class" : "Marked present in class", where: child.class_label }); }
  events.sort((a, b) => a.at.localeCompare(b.at));
  if (pref.error && !notThere(pref.error)) check(pref);
  const saved = (pref.data as { prefs: Record<string, Pref> } | null)?.prefs ?? {};
  const d = defaults();
  return { date: day, events: events.map(({ at: _at, ...e }) => e), alerts: ALERTS.map(([key, label]) => ({ key, label, ...(saved[key] ?? d[key]) })) };
}

export async function saveAlerts(inst: string, me: string, input: unknown) {
  const one_ = z.object({ app: z.boolean(), sms: z.boolean() }).strict();
  const i = z.object({ student_id: uid, prefs: z.object(Object.fromEntries(ALERTS.map(([k]) => [k, one_])) as Record<(typeof ALERTS)[number][0], typeof one_>).partial().strict() }).strict().parse(input);
  const { child } = await childOf(inst, me, i.student_id);
  const r = await supabaseAdmin.from("parent_alert_prefs").upsert({ institution_id: inst, student_id: child.id, profile_id: me, prefs: i.prefs, updated_at: new Date().toISOString() }, { onConflict: "student_id,profile_id" }).select("student_id");
  if (notThere(r.error)) throw new HttpError(503, NOT_ON);
  check(r);
  return { ok: true };
}

// ═════════════ fees: structure, and every child's dues and payments ═════════════
export async function feeStructure(inst: string, me: string, studentId?: unknown) {
  const { child } = await childOf(inst, me, studentId);
  const [s, set, plan] = await Promise.all([
    schedule(inst, child.id), feeSettings(inst),
    supabaseAdmin.from("student_fee_plans").select("group_id, transport_id, hostel_id, concession_pct, concession_amount").eq("student_id", child.id).maybeSingle(),
  ]);
  const terms = s.terms.map((t) => t.name);
  if (!s.has_plan) return { class_label: child.class_label, terms, rows: [], totals: [], year: 0, late: set.late_enabled ? set : null, due_dates: s.terms.map((t) => t.date) };
  const p = check(plan) as { group_id: string | null; transport_id: string | null; hostel_id: string | null; concession_pct: number; concession_amount: number } | null;
  let group = p?.group_id ?? null;
  if (!group) {
    // no saved plan: the school's active fee group for this class, as the fee office works it out
    const [g, grades] = await Promise.all([supabaseAdmin.from("fee_groups").select("id, classes").eq("institution_id", inst).eq("status", "Active"), supabaseAdmin.from("grades").select("name, sort_order").eq("institution_id", inst)]);
    const { inGroup } = await import("../school/fees.service");
    group = ((check(g) ?? []) as { id: string; classes: string }[]).find((x) => inGroup(child.grade_name, x.classes, (check(grades) ?? []) as { name: string; sort_order: number }[]))?.id ?? null;
  }
  const [st, ov, opt] = await Promise.all([
    group ? supabaseAdmin.from("fee_structure").select("head_id, amount, fee_heads:head_id!inner(name, institution_id)").eq("group_id", group).eq("fee_heads.institution_id", inst) : Promise.resolve({ data: [], error: null }),
    child.section_id ? supabaseAdmin.from("fee_section_overrides").select("head_id, amount").eq("section_id", child.section_id) : Promise.resolve({ data: [], error: null }),
    supabaseAdmin.from("fee_optional").select("id, amount_year").eq("institution_id", inst),
  ]);
  const O = new Map(((check(ov) ?? []) as { head_id: string; amount: number }[]).map((x) => [x.head_id, x.amount]));
  const OP = new Map(((check(opt) ?? []) as { id: string; amount_year: number }[]).map((x) => [x.id, x.amount_year]));
  const n = set.terms.length;
  const split = (annual: number) => set.terms.map((pct, t) => (t === n - 1 ? annual - set.terms.slice(0, n - 1).reduce((a, q) => a + Math.round((annual * q) / 100), 0) : Math.round((annual * pct) / 100)));
  const heads = ((check(st) ?? []) as unknown as { head_id: string; amount: number; fee_heads: { name: string } | { name: string }[] | null }[]).map((h) => ({ head: one(h.fee_heads)?.name ?? "Fee", year: O.get(h.head_id) ?? h.amount }));
  const gross = heads.reduce((a, h) => a + h.year, 0);
  const off = gross - Math.max(0, Math.round(gross * (1 - (p?.concession_pct ?? 0) / 100)) - (p?.concession_amount ?? 0));
  if (off > 0) heads.push({ head: "Concession", year: -off });
  for (const [name, id] of [["Transport fee", p?.transport_id], ["Hostel fee", p?.hostel_id]] as const) { const y = id ? OP.get(id) ?? 0 : 0; if (y) heads.push({ head: name, year: y }); }
  // the term columns come from the fee engine, so they always add up to what is actually billed
  const totals = s.terms.map((t) => t.amount);
  const rows = heads.filter((h) => h.year !== 0).map((h) => ({ head: h.head, terms: split(h.year), year: h.year }));
  return { class_label: child.class_label, terms, rows, totals, year: totals.reduce((a, b) => a + b, 0), late: set.late_enabled ? { per_day: set.late_per_day, grace: set.late_grace, max: set.late_max } : null, due_dates: s.terms.map((t) => t.date) };
}

// ═════════════ school store: uniforms and books, paid online ═════════════
const STORE = /uniform|book|stationery/i;
async function storeItems(inst: string) {
  const rows = (check(await supabaseAdmin.from("inv_items").select(`id, name, in_stock, unit_price${(await ready131()) ? ", size" : ""}, inv_categories:category_id(name, status)`).eq("institution_id", inst).gt("unit_price", 0).order("name").limit(500)) ?? []) as unknown as { id: string; name: string; in_stock: number; unit_price: number; size?: string; inv_categories: { name: string; status: string } | { name: string; status: string }[] | null }[];
  return rows.filter((r) => { const c = one(r.inv_categories); return !!c && c.status === "Active" && STORE.test(c.name); })
    .map((r) => ({ id: r.id, name: r.size ? `${r.name} · ${r.size}` : r.name, category: one(r.inv_categories)!.name, price: r.unit_price, in_stock: r.in_stock > 0, size: r.size || (/(?:size\s*)?\b(\d{2}|XS|S|M|L|XL|XXL)\s*$/.exec(r.name)?.[1] ?? "") }));
}
export async function store(inst: string, me: string, studentId?: unknown) {
  const { child } = await childOf(inst, me, studentId);
  const [items, bills, ready] = await Promise.all([
    storeItems(inst),
    supabaseAdmin.from("store_bills").select(`id, code, amount, sold_on, sold_at${(await ready130()) ? ", collected_on" : ""}${(await ready131()) ? ", ready_on" : ""}`).eq("institution_id", inst).eq("student_id", child.id).order("sold_on", { ascending: false }).limit(100),
    supabaseAdmin.from("parent_store_orders").select("id").eq("institution_id", inst).limit(1),
  ]);
  const B = (check(bills) ?? []) as unknown as { id: string; code: string; amount: number; sold_on: string; sold_at: string; collected_on?: string | null; ready_on?: string | null }[];
  const lines = (B.length ? check(await supabaseAdmin.from("store_bill_lines").select("bill_id, qty, inv_items:item_id(name)").in("bill_id", B.map((b) => b.id))) : []) as unknown as { bill_id: string; qty: number; inv_items: { name: string } | { name: string }[] | null }[];
  if (ready.error && !notThere(ready.error)) check(ready);
  return {
    student: { id: child.id, name: child.name, first_name: child.first_name }, online: razorpayConfigured() && !ready.error, items,
    orders: B.map((b) => ({ id: b.id, code: b.code, date: b.sold_on, amount: b.amount, where: b.sold_at, collect: parentCollect(b), items: lines.filter((l) => l.bill_id === b.id).map((l) => `${one(l.inv_items)?.name ?? "Item"}${l.qty > 1 ? ` × ${l.qty}` : ""}`).join(", ") })),
  };
}
export async function storeOrder(inst: string, me: string, input: unknown) {
  const i = z.object({ student_id: uid, item_id: uid }).strict().parse(input);
  const { fam, child } = await childOf(inst, me, i.student_id);
  const item = (await storeItems(inst)).find((x) => x.id === i.item_id);
  if (!item) throw new HttpError(404, "That item is not in the school store.");
  if (!item.in_stock) throw new HttpError(409, "That item is out of stock.");
  if (!razorpayConfigured()) throw new HttpError(503, "Online payments are not set up for this school yet. Please buy at the store counter.");
  const probe = await supabaseAdmin.from("parent_store_orders").select("id").eq("institution_id", inst).limit(1);
  if (notThere(probe.error)) throw new HttpError(503, NOT_ON);
  check(probe);
  const order = await createOrder({ amountPaise: item.price * 100, receipt: `store-${Date.now().toString(36)}`, notes: { institution_id: inst, student_id: child.id, purpose: "school_store" } });
  check(await supabaseAdmin.from("parent_store_orders").insert({ institution_id: inst, student_id: child.id, item_id: item.id, amount: item.price, order_id: order.id, created_by: me }).select("id"));
  return { order_id: order.id, amount: order.amount, currency: order.currency, key_id: process.env.RAZORPAY_KEY_ID ?? "", name: item.name, parent: fam.guardian.full_name };
}
/** Marks a paid store order and makes its bill. Safe to run twice: only the first run finds the order still open. */
async function settle(orderId: string, paymentId: string): Promise<boolean> {
  const won = await supabaseAdmin.from("parent_store_orders").update({ status: "Paid", payment_id: paymentId.slice(0, 60) }).eq("order_id", orderId).in("status", ["Pending", "Failed"]).select("id, institution_id, student_id, item_id, amount");
  if (notThere(won.error)) return false;
  const row = (check(won) as { id: string; institution_id: string; student_id: string; item_id: string; amount: number }[])[0];
  if (!row) return !!check(await supabaseAdmin.from("parent_store_orders").select("id").eq("order_id", orderId).maybeSingle());
  const bill = check(await supabaseAdmin.from("store_bills").insert({ institution_id: row.institution_id, student_id: row.student_id, amount: row.amount, paid_by: "Online", sold_at: "Parent app", sold_on: today() }).select("id").single()) as { id: string };
  check(await supabaseAdmin.from("store_bill_lines").insert({ bill_id: bill.id, item_id: row.item_id, qty: 1, price: row.amount }).select("bill_id"));
  // the money is already taken: if the counter sold the last one meanwhile, the bill stands and the store sees the order
  await moveStock(row.institution_id, row.item_id, -1).catch((e) => console.error("School store stock not reduced:", orderId, e instanceof Error ? e.message : e));
  check(await supabaseAdmin.from("parent_store_orders").update({ bill_id: bill.id }).eq("id", row.id).select("id"));
  return true;
}
export const settleStoreOrder = async (orderId: string, paymentId: string) => (/^order_[A-Za-z0-9]{4,40}$/.test(orderId) ? settle(orderId, paymentId) : false);
export async function storeVerify(inst: string, me: string, input: unknown) {
  const i = z.object({ razorpay_order_id: z.string().regex(/^order_[A-Za-z0-9]{4,40}$/), razorpay_payment_id: z.string().min(1).max(60), razorpay_signature: z.string().min(1).max(200) }).strict().parse(input);
  const own = check(await supabaseAdmin.from("parent_store_orders").select("id").eq("institution_id", inst).eq("created_by", me).eq("order_id", i.razorpay_order_id).maybeSingle());
  if (!own) throw new HttpError(404, "Order not found.");
  if (!verifyCheckoutSignature(i.razorpay_order_id, i.razorpay_payment_id, i.razorpay_signature)) throw new HttpError(400, "The payment could not be verified. If money was taken it will be matched by the school.");
  await settle(i.razorpay_order_id, i.razorpay_payment_id);
  return { ok: true };
}

// ═════════════ concessions ═════════════
export const CONCESSION_BUCKET = "concession-docs";
export const MAX_DOC = 5 * 1024 * 1024;
const SIGS = [
  { mime: "application/pdf", ext: "pdf", ok: (b: Buffer) => b.subarray(0, 5).toString("latin1") === "%PDF-" },
  { mime: "image/png", ext: "png", ok: (b: Buffer) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: "image/jpeg", ext: "jpg", ok: (b: Buffer) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
];
export async function concessionTypes(inst: string) {
  const rows = (check(await supabaseAdmin.from("fee_concession_types").select("name, kind, value, for_whom").eq("institution_id", inst).order("name").limit(50)) ?? []) as { name: string; kind: string; value: number; for_whom: string }[];
  return { types: rows.map((r) => ({ name: r.name, amount: r.kind === "Percentage" ? `${r.value}% of the year's fee` : `₹${r.value.toLocaleString("en-IN")}`, for_whom: r.for_whom })) };
}
const CTYPE: [RegExp, string][] = [[/sibling/i, "Sibling"], [/staff/i, "Staff ward"], [/merit|scholar/i, "Scholarship"], [/aid|need/i, "Financial aid"], [/waiver/i, "Fee waiver"], [/discount/i, "Discount"]];
export async function askPercentConcession(inst: string, me: string, input: unknown) {
  const i = z.object({ student_id: uid, type: z.string().trim().min(2).max(60), percent: z.number().int().min(1).max(100), reason: z.string().trim().min(3, "Tell the school why.").max(200) }).strict().parse(input);
  const { child } = await childOf(inst, me, i.student_id);
  const open = (check(await supabaseAdmin.from("fee_concessions").select("id").eq("institution_id", inst).eq("student_id", child.id).eq("source", "Parent").in("status", ["Pending", "Under review", "Info asked"]).limit(1)) ?? []) as unknown[];
  if (open.length) throw new HttpError(409, "A concession request for this child is already waiting for a decision.");
  const s = await schedule(inst, child.id);
  const year = s.terms.reduce((n, t) => n + t.amount, 0);
  const amount = Math.round((year * i.percent) / 100);
  if (!s.has_plan || amount < 1) throw new HttpError(409, "No fee plan has been set for this child yet, so a concession can't be worked out.");
  const school = check(await supabaseAdmin.from("fee_concession_types").select("name").eq("institution_id", inst).eq("name", i.type).limit(1)) as unknown[];
  const ctype = CTYPE.find(([re]) => re.test(i.type))?.[1] ?? "Other";
  const made = await addConcession(inst, { student_id: child.id, ctype, reason: `${i.percent}% asked · ${i.reason}`.slice(0, 200), amount, source: "Parent", ...(school.length ? { type_name: i.type } : {}) }) as unknown as { id: string; code: string };
  return { id: made.id, code: made.code, amount };
}
/** A PDF or photo for the parent's own request, while it still waits for a decision. */
export async function attachDocument(inst: string, me: string, id: string, fileName: string, mime: string, data: Buffer) {
  const fam = await family(inst, me);
  const row = check(await supabaseAdmin.from("fee_concessions").select("id, student_id, source, status").eq("id", uid.parse(id)).eq("institution_id", inst).maybeSingle()) as { id: string; student_id: string; source: string; status: string } | null;
  if (!row || row.source !== "Parent" || !fam.children.some((c) => c.id === row.student_id)) throw new HttpError(404, "Request not found.");
  if (!["Pending", "Under review", "Info asked"].includes(row.status)) throw new HttpError(409, "That request is already decided.");
  if (!data.length) throw new HttpError(400, "Choose a file.");
  if (data.length > MAX_DOC) throw new HttpError(413, "The file is larger than 5 MB.");
  const sig = SIGS.find((s) => s.mime === mime);
  if (!sig || !sig.ok(data)) throw new HttpError(415, "Upload a PDF, JPG or PNG file.");
  await checkUploadLimits(sig.ext, data.length);
  const probe = await supabaseAdmin.from("fee_concessions").select("attachment_path").eq("id", row.id).maybeSingle();
  if (notThere(probe.error)) throw new HttpError(503, "Documents can't be attached yet. Please hand it to the school office.");
  const old = (check(probe) as { attachment_path: string | null } | null)?.attachment_path;
  const made = await supabaseAdmin.storage.createBucket(CONCESSION_BUCKET, { public: false, fileSizeLimit: MAX_DOC });
  if (made.error && !/already exists|duplicate/i.test(made.error.message)) throw new HttpError(503, "File storage is not available right now. Please try again later.");
  const path = `${inst}/${row.id}/${randomUUID()}.${sig.ext}`;
  const up = await supabaseAdmin.storage.from(CONCESSION_BUCKET).upload(path, data, { contentType: sig.mime, upsert: false });
  if (up.error) throw new HttpError(502, "Could not store the file. Please try again.");
  const name = fileName.replace(/[^\w.\- ()]/g, "_").slice(0, 100) || "document";
  check(await supabaseAdmin.from("fee_concessions").update({ attachment_path: path, attachment_name: name }).eq("id", row.id).eq("institution_id", inst).select("id"));
  if (old) await supabaseAdmin.storage.from(CONCESSION_BUCKET).remove([old]);
  return { ok: true };
}
