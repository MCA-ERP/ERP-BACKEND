import { randomUUID } from "node:crypto";
import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { createOrder, razorpayConfigured, verifyCheckoutSignature } from "../../lib/razorpay";
import { addRequest } from "../school/parent-extra.service";
import { one } from "../teacher/teacher.service";
import { childOf, family, forFamily, today, type Child, type Family } from "./parent-core";
import { teachersOf } from "./parent-school.service";
import { CATEGORIES, dueAt, need133, ready133 } from "../hostel/hostel-rules";
import { checkUploadLimits } from "../../lib/private-files";

/**
 * The Parent portal's canteen wallet, requests to school offices, chat, surveys, event replies and notification choices.
 * Everything starts from the signed-in parent's own children; a child, teacher, chat, event or survey named by the browser
 * is checked against what this family may see before anything is read or written.
 */
const uid = z.string().uuid("Invalid id.");
const txt = (max: number) => z.string().trim().max(max);
const notThere = (e: { code?: string } | null | undefined) => !!e && ["42P01", "42703", "PGRST204", "PGRST205"].includes(e.code ?? "");
const NOT_ON = "This is not switched on for your school yet. Please contact the school office.";
const istDay = (iso: string) => new Date(iso).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const stamp = (iso: string) => `${istDay(iso)} ${new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" })}`;

// ═════════════ canteen wallet ═════════════
export async function wallet(inst: string, me: string, studentId?: unknown) {
  const { child } = await childOf(inst, me, studentId);
  const [w, sales, txns, tops, health] = await Promise.all([
    supabaseAdmin.from("canteen_wallets").select("*").eq("student_id", child.id).eq("institution_id", inst).maybeSingle(),
    supabaseAdmin.from("canteen_sales").select("items, amount, sold_at").eq("institution_id", inst).eq("student_id", child.id).order("sold_at", { ascending: false }).limit(300),
    supabaseAdmin.from("canteen_txns").select("kind, amount, txn_on").eq("institution_id", inst).eq("student_id", child.id).eq("kind", "Top-up").order("txn_on", { ascending: false }).limit(200),
    supabaseAdmin.from("parent_topups").select("amount, paid_at").eq("institution_id", inst).eq("student_id", child.id).eq("status", "Paid").order("paid_at", { ascending: false }).limit(200),
    supabaseAdmin.from("student_health").select("allergies").eq("student_id", child.id).maybeSingle(),
  ]);
  if (tops.error && !notThere(tops.error)) check(tops);
  const card = check(w) as { balance: number; daily_limit: number; blocked?: string } | null;
  const S = (check(sales) ?? []) as { items: string; amount: number; sold_at: string }[];
  const month = today().slice(0, 7);
  const allergy = String((check(health) as { allergies?: string } | null)?.allergies ?? "");
  const blocked = (card?.blocked ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (/peanut/i.test(allergy) && !blocked.some((x) => /peanut/i.test(x))) blocked.push("Peanuts");
  const items = [
    ...S.map((s) => ({ when: stamp(s.sold_at), type: "Purchase", details: s.items, amount: -s.amount })),
    ...((check(txns) ?? []) as { amount: number; txn_on: string }[]).map((t) => ({ when: t.txn_on, type: "Top-up", details: "At the school office", amount: t.amount })),
    ...(((tops.data ?? []) as { amount: number; paid_at: string }[]).map((t) => ({ when: stamp(t.paid_at), type: "Top-up", details: "Online", amount: t.amount }))),
  ].sort((a, b) => b.when.localeCompare(a.when));
  const mine = S.filter((s) => istDay(s.sold_at).startsWith(month));
  return {
    student: { id: child.id, name: child.name, first_name: child.first_name, class_label: child.class_label },
    online: razorpayConfigured() && !tops.error, can_save: card ? "blocked" in card : !tops.error,
    balance: card?.balance ?? 0, daily_limit: card?.daily_limit ?? 150,
    spent_today: S.filter((s) => istDay(s.sold_at) === today()).reduce((n, s) => n + s.amount, 0),
    month: { spent: mine.reduce((n, s) => n + s.amount, 0), purchases: mine.length },
    blocked, own_blocked: card?.blocked ?? "", items,
  };
}
export async function saveWallet(inst: string, me: string, input: unknown) {
  const i = z.object({ student_id: uid, daily_limit: z.number().int().min(0).max(5000), blocked: txt(200) }).strict().parse(input);
  const { child } = await childOf(inst, me, i.student_id);
  const cur = check(await supabaseAdmin.from("canteen_wallets").select("balance").eq("student_id", child.id).eq("institution_id", inst).maybeSingle()) as { balance: number } | null;
  const r = await supabaseAdmin.from("canteen_wallets").upsert({ student_id: child.id, institution_id: inst, balance: cur?.balance ?? 0, daily_limit: i.daily_limit, blocked: i.blocked }, { onConflict: "student_id" }).select("student_id");
  if (notThere(r.error)) throw new HttpError(503, NOT_ON);
  check(r);
  return { ok: true };
}
export async function topUpOrder(inst: string, me: string, input: unknown) {
  const i = z.object({ student_id: uid, amount: z.number().int().min(100, "The smallest top-up is ₹100.").max(5000, "The largest top-up is ₹5,000.") }).strict().parse(input);
  const { fam, child } = await childOf(inst, me, i.student_id);
  if (!razorpayConfigured()) throw new HttpError(503, "Online payments are not set up for this school yet. Please top up at the school office.");
  const probe = await supabaseAdmin.from("parent_topups").select("id").eq("institution_id", inst).limit(1);
  if (notThere(probe.error)) throw new HttpError(503, NOT_ON);
  check(probe);
  const order = await createOrder({ amountPaise: i.amount * 100, receipt: `wallet-${Date.now().toString(36)}`, notes: { institution_id: inst, student_id: child.id, purpose: "canteen_wallet" } });
  check(await supabaseAdmin.from("parent_topups").insert({ institution_id: inst, student_id: child.id, amount: i.amount, order_id: order.id, created_by: me }).select("id"));
  return { order_id: order.id, amount: order.amount, currency: order.currency, key_id: process.env.RAZORPAY_KEY_ID ?? "", name: child.name, parent: fam.guardian.full_name };
}
/** Adds a paid top-up to the wallet. Safe to run twice: only the first run finds the order still open. */
export async function settleTopUp(orderId: string, paymentId: string): Promise<boolean> {
  if (!/^order_[A-Za-z0-9]{4,40}$/.test(orderId)) return false;
  const won = await supabaseAdmin.from("parent_topups").update({ status: "Paid", payment_id: paymentId.slice(0, 60), paid_at: new Date().toISOString() }).eq("order_id", orderId).in("status", ["Pending", "Failed"]).select("institution_id, student_id, amount");
  if (notThere(won.error)) return false;
  const row = (check(won) as { institution_id: string; student_id: string; amount: number }[])[0];
  if (!row) return !!check(await supabaseAdmin.from("parent_topups").select("id").eq("order_id", orderId).maybeSingle());
  const cur = check(await supabaseAdmin.from("canteen_wallets").select("balance, daily_limit").eq("student_id", row.student_id).maybeSingle()) as { balance: number; daily_limit: number } | null;
  check(await supabaseAdmin.from("canteen_wallets").upsert({ student_id: row.student_id, institution_id: row.institution_id, balance: (cur?.balance ?? 0) + row.amount, daily_limit: cur?.daily_limit ?? 150 }, { onConflict: "student_id" }).select("student_id"));
  return true;
}
const signed = z.object({ razorpay_order_id: z.string().regex(/^order_[A-Za-z0-9]{4,40}$/), razorpay_payment_id: z.string().min(1).max(60), razorpay_signature: z.string().min(1).max(200) }).strict();
export async function topUpVerify(inst: string, me: string, input: unknown) {
  const i = signed.parse(input);
  if (!check(await supabaseAdmin.from("parent_topups").select("id").eq("institution_id", inst).eq("created_by", me).eq("order_id", i.razorpay_order_id).maybeSingle())) throw new HttpError(404, "Order not found.");
  if (!verifyCheckoutSignature(i.razorpay_order_id, i.razorpay_payment_id, i.razorpay_signature)) throw new HttpError(400, "The payment could not be verified. If money was taken it will be matched by the school.");
  await settleTopUp(i.razorpay_order_id, i.razorpay_payment_id);
  return { ok: true };
}

// ═════════════ requests to the school offices ═════════════
const iso = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose the date.");
const note = txt(200).optional();
const FORMS = {
  transport: { type: "Transport change", body: z.object({ need: z.enum(["School transport", "Different stop", "Stop using the bus"]), stop: txt(100).optional(), from: iso, note }).strict() },
  hostel: { type: "Hostel application", body: z.object({ boarding: z.enum(["Weekly boarding", "Full boarding", "Day boarding"]), from: txt(40).min(1), room: z.enum(["Twin room", "Four-bed room", "Dormitory"]), food: z.enum(["Vegetarian", "Non-vegetarian", "Jain"]), town: txt(60).optional(), note }).strict() },
  counselling: { type: "Counselling", body: z.object({ about: z.enum(["Studies and exam stress", "Friendships and behaviour", "Career guidance", "Something at home", "Other"]), who: z.enum(["Parent and child", "Parent only", "Child only"]), day: iso, time: z.enum(["Morning", "Afternoon"]), note }).strict() },
  hostel_leave: { type: "Hostel leave", body: z.object({ outing: z.enum(["Home leave", "Outing"]), from: iso, out: z.string().regex(/^\d{2}:\d{2}$/, "Choose the time."), back_on: iso, back: z.string().regex(/^\d{2}:\d{2}$/, "Choose the time."), collector: txt(80).min(2, "Who will take your child?"), consent: z.literal(true, { message: "Tick the consent box." }), note }).strict() },
  medication: { type: "Medication consent", body: z.object({ medicine: txt(80).min(2, "Enter the medicine."), dose: txt(60).min(2, "Enter the dose and time."), from: iso, to: iso, consent: z.literal(true, { message: "Tick the consent box." }), note }).strict() },
  pickup: { type: "Early pickup", body: z.object({ date: iso, time: z.string().regex(/^\d{2}:\d{2}$/, "Choose the time."), collector: txt(80).min(2, "Who will collect?"), phone: z.string().trim().regex(/^\+?[\d\s-]{10,15}$/, "Enter a 10-digit mobile."), note }).strict() },
} as const;
export type FormKey = keyof typeof FORMS;
const line = (kind: FormKey, v: Record<string, unknown>) => {
  const parts: Record<FormKey, unknown[]> = {
    transport: [v.need, v.stop && `stop: ${v.stop}`, `from ${v.from}`],
    hostel: [v.boarding, `from ${v.from}`, v.room, v.food, v.town && `home: ${String(v.town).replace(/·/g, "-")}`],
    counselling: [v.about, v.who, `${v.day}, ${v.time}`],
    medication: [v.medicine, v.dose, `${v.from} to ${v.to}`, "consent given"],
    hostel_leave: [v.outing, `${v.from} ${v.out} to ${v.back_on} ${v.back}`, v.collector, "consent given"],
    pickup: [`${v.date} at ${v.time}`, `${v.collector} (${v.phone})`],
  };
  return [...parts[kind], v.note].filter(Boolean).join(" · ").slice(0, 400);
};
export async function officeRequest(inst: string, me: string, input: unknown) {
  const head = z.object({ kind: z.enum(Object.keys(FORMS) as [FormKey, ...FormKey[]]), student_id: uid }).passthrough().parse(input);
  const { kind, student_id, ...rest } = head;
  const v = FORMS[kind].body.parse(rest) as Record<string, unknown>;
  if (kind === "medication" && String(v.to) < String(v.from)) throw new HttpError(400, "The end date is before the start.");
  if (kind === "pickup" && String(v.date) < today()) throw new HttpError(400, "Choose today or a later date.");
  if (kind === "hostel_leave") {
    if (String(v.from) < today()) throw new HttpError(400, "Choose today or a later date.");
    if (`${v.back_on} ${v.back}` <= `${v.from} ${v.out}`) throw new HttpError(400, "The return must be after leaving.");
    // " · " separates the parts the hostel reads back
    v.collector = String(v.collector).replace(/·/g, "-");
  }
  const { fam, child } = await childOf(inst, me, student_id);
  if (kind === "hostel_leave" && !(await residentBed(inst, child.id))) throw new HttpError(409, "Only a hostel resident can ask for an outing or home leave.");
  const open = (check(await supabaseAdmin.from("parent_requests").select("id").eq("institution_id", inst).eq("kind", "app").eq("req_type", FORMS[kind].type).eq("student_id", child.id).eq("status", "Sent").limit(3)) ?? []) as unknown[];
  if (open.length >= 3) throw new HttpError(409, "Your earlier requests of this kind are still waiting with the school.");
  return addRequest(inst, { kind: "app", guardian_id: fam.guardian.id, student_id: child.id, req_type: FORMS[kind].type, details: line(kind, v) }, me);
}
export async function myOfficeRequests(inst: string, me: string) {
  const fam = await family(inst, me);
  const rows = (check(await supabaseAdmin.from("parent_requests").select("id, code, req_type, details, student_id, raised_on, status").eq("institution_id", inst).in("guardian_id", fam.guardianIds).in("kind", ["app", "other"]).order("raised_on", { ascending: false }).limit(200)) ?? []) as { id: string; code: string; req_type: string | null; details: string; student_id: string | null; raised_on: string; status: string }[];
  return { items: rows.map((r) => ({ id: r.id, code: r.code, type: r.req_type ?? "Request", details: r.details, child: fam.children.find((c) => c.id === r.student_id)?.first_name ?? "", date: r.raised_on, status: r.status })) };
}
// ═════════════ hostel: the child's bed, outings and complaints ═════════════
async function residentBed(inst: string, studentId: string) {
  return check(await supabaseAdmin.from("hostel_allocations").select("bed_id, from_date, status").eq("institution_id", inst).eq("student_id", studentId).neq("status", "Vacated").maybeSingle()) as { bed_id: string; from_date: string; status: string } | null;
}
/** One child's hostel: the bed, the outings and home leave, and the complaints raised about their stay. */
export async function hostel(inst: string, me: string, studentId: unknown) {
  const { child } = await childOf(inst, me, studentId);
  const al = await residentBed(inst, child.id);
  if (!al) return { resident: false, bed: "", hostel: "", warden: "", since: null, status: "", categories: [...CATEGORIES], outings: [], complaints: [], changes: [], ratings: [] };
  const bed = check(await supabaseAdmin.from("hostel_beds").select("seq, room:room_id(code, hostel:hostel_id(name, warden))").eq("id", al.bed_id).eq("institution_id", inst).maybeSingle()) as unknown as { seq: number; room: { code: string; hostel: { name: string; warden: string } | null } | null } | null;
  const ready = await ready133();
  const [outs, comps, changes, ratings] = await Promise.all([
    supabaseAdmin.from("hostel_attendance").select(ready ? "id, att_date, kind, out_time, in_time, status, back_on, back_by" : "id, att_date, kind, out_time, in_time, status").eq("institution_id", inst).eq("student_id", child.id).neq("kind", "Night roll call").order("att_date", { ascending: false }).limit(20),
    supabaseAdmin.from("hostel_complaints").select(ready ? "id, code, issue, status, raised_on, category, resolution" : "id, code, issue, status, raised_on").eq("institution_id", inst).eq("student_id", child.id).order("raised_on", { ascending: false }).limit(20),
    ready ? supabaseAdmin.from("hostel_room_changes").select("id, code, reason, asked_on, status, reply").eq("institution_id", inst).eq("student_id", child.id).order("asked_on", { ascending: false }).limit(10) : Promise.resolve({ data: [], error: null }),
    ready ? supabaseAdmin.from("mess_feedback").select("id, meal, rating, comment, meal_date").eq("institution_id", inst).eq("student_id", child.id).order("meal_date", { ascending: false }).limit(10) : Promise.resolve({ data: [], error: null }),
  ]);
  return {
    changes: (check(changes) ?? []) as { id: string; code: string; reason: string; asked_on: string; status: string; reply: string }[],
    ratings: (check(ratings) ?? []) as { id: string; meal: string; rating: number; comment: string; meal_date: string }[],
    resident: true, bed: bed?.room ? `${bed.room.code}-${"ABCDEFGHIJKL"[bed.seq - 1] ?? bed.seq}` : "", hostel: bed?.room?.hostel?.name ?? "", warden: bed?.room?.hostel?.warden ?? "", since: al.from_date, status: al.status, categories: [...CATEGORIES],
    outings: (check(outs) ?? []) as unknown as { id: string; att_date: string; kind: string; out_time: string | null; in_time: string | null; status: string; back_on?: string | null; back_by?: string }[],
    complaints: (check(comps) ?? []) as unknown as { id: string; code: string; issue: string; status: string; raised_on: string; category?: string; resolution?: string }[],
  };
}
export async function hostelComplaint(inst: string, me: string, input: unknown) {
  const i = z.object({ student_id: uid, category: z.enum(CATEGORIES), issue: txt(160).min(3, "Describe the problem.") }).strict().parse(input);
  const { fam, child } = await childOf(inst, me, i.student_id);
  await need133();
  const al = await residentBed(inst, child.id);
  if (!al) throw new HttpError(409, "Only a hostel resident's parent can raise a hostel complaint.");
  const bed = check(await supabaseAdmin.from("hostel_beds").select("room:room_id(code)").eq("id", al.bed_id).eq("institution_id", inst).maybeSingle()) as unknown as { room: { code: string } | null } | null;
  const open = (check(await supabaseAdmin.from("hostel_complaints").select("id").eq("institution_id", inst).eq("student_id", child.id).neq("status", "Resolved").limit(10)) ?? []) as unknown[];
  if (open.length >= 5) throw new HttpError(429, "Your earlier complaints are still open with the hostel.");
  const raised = new Date().toISOString();
  return check(await supabaseAdmin.from("hostel_complaints").insert({ institution_id: inst, student_id: child.id, room_code: bed?.room?.code ?? "", issue: i.issue, category: i.category, guardian_id: fam.guardian.id, raised_on: today(), raised_at: raised, due_at: dueAt(raised, false) }).select("id, code").single());
}
export async function hostelRoomChange(inst: string, me: string, input: unknown) {
  const i = z.object({ student_id: uid, reason: txt(200).min(5, "Say why a change is needed.") }).strict().parse(input);
  const { fam, child } = await childOf(inst, me, i.student_id);
  await need133();
  if (!(await residentBed(inst, child.id))) throw new HttpError(409, "Only a hostel resident can ask for a room change.");
  const made = await supabaseAdmin.from("hostel_room_changes").insert({ institution_id: inst, student_id: child.id, reason: i.reason, guardian_id: fam.guardian.id, asked_on: today() }).select("id, code").single();
  if (made.error?.code === "23505") throw new HttpError(409, "A room change request is already waiting with the hostel.");
  return check(made);
}
/** One rating a meal a day; rating it again replaces it. */
export async function messRating(inst: string, me: string, input: unknown) {
  const i = z.object({ student_id: uid, meal: z.enum(["Breakfast", "Lunch", "Snacks", "Dinner"]), rating: z.number().int().min(1, "Choose 1 to 5.").max(5), comment: txt(200).default("") }).strict().parse(input);
  const { child } = await childOf(inst, me, i.student_id);
  await need133();
  if (!(await residentBed(inst, child.id))) throw new HttpError(409, "Only a hostel resident's meals can be rated.");
  check(await supabaseAdmin.from("mess_feedback").upsert({ institution_id: inst, student_id: child.id, meal: i.meal, rating: i.rating, comment: i.comment, meal_date: today() }, { onConflict: "student_id,meal,meal_date" }).select("id"));
  return { ok: true };
}

export async function transportStops(inst: string) {
  const rows = (check(await supabaseAdmin.from("tr_stops").select("name").eq("institution_id", inst).eq("status", "Active").order("name").limit(500)) ?? []) as { name: string }[];
  return { stops: [...new Set(rows.map((r) => r.name))] };
}
export const PRESCRIPTION_BUCKET = "parent-request-docs";
export const MAX_DOC = 5 * 1024 * 1024;
const SIGS = [
  { mime: "application/pdf", ext: "pdf", ok: (b: Buffer) => b.subarray(0, 5).toString("latin1") === "%PDF-" },
  { mime: "image/png", ext: "png", ok: (b: Buffer) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: "image/jpeg", ext: "jpg", ok: (b: Buffer) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
];
export async function attachPrescription(inst: string, me: string, id: string, fileName: string, mime: string, data: Buffer) {
  const fam = await family(inst, me);
  const row = check(await supabaseAdmin.from("parent_requests").select("id, guardian_id, req_type, status").eq("id", uid.parse(id)).eq("institution_id", inst).maybeSingle()) as { id: string; guardian_id: string; req_type: string | null; status: string } | null;
  if (!row || !fam.guardianIds.includes(row.guardian_id) || row.req_type !== "Medication consent") throw new HttpError(404, "Request not found.");
  if (row.status !== "Sent") throw new HttpError(409, "That request is already decided.");
  if (!data.length) throw new HttpError(400, "Choose a file.");
  if (data.length > MAX_DOC) throw new HttpError(413, "The file is larger than 5 MB.");
  const sig = SIGS.find((s) => s.mime === mime);
  if (!sig || !sig.ok(data)) throw new HttpError(415, "Upload a PDF, JPG or PNG file.");
  await checkUploadLimits(sig.ext, data.length);
  const probe = await supabaseAdmin.from("parent_requests").select("attachment_path").eq("id", row.id).maybeSingle();
  if (notThere(probe.error)) throw new HttpError(503, "Documents can't be attached yet. Please hand it to the school nurse.");
  const made = await supabaseAdmin.storage.createBucket(PRESCRIPTION_BUCKET, { public: false, fileSizeLimit: MAX_DOC });
  if (made.error && !/already exists|duplicate/i.test(made.error.message)) throw new HttpError(503, "File storage is not available right now. Please try again later.");
  const path = `${inst}/${row.id}/${randomUUID()}.${sig.ext}`;
  if ((await supabaseAdmin.storage.from(PRESCRIPTION_BUCKET).upload(path, data, { contentType: sig.mime, upsert: false })).error) throw new HttpError(502, "Could not store the file. Please try again.");
  check(await supabaseAdmin.from("parent_requests").update({ attachment_path: path, attachment_name: fileName.replace(/[^\w.\- ()]/g, "_").slice(0, 100) || "prescription" }).eq("id", row.id).eq("institution_id", inst).select("id"));
  return { ok: true };
}

// ═════════════ chat: one thread with each teacher, and the class groups ═════════════
interface Thread { id: string; title: string; subtitle: string; kind: string; section_id: string | null }
const groupsOf = (children: Child[]) => children.map((c) => c.section_id).filter(Boolean);
/** The threads this family may open: their own direct chats, and the parents' group of each child's class. */
async function myThreads(inst: string, me: string, fam: Family) {
  const mine = (check(await supabaseAdmin.from("chat_members").select("thread_id").in("guardian_id", fam.guardianIds).limit(200)) ?? []) as { thread_id: string }[];
  const ids = mine.map((m) => m.thread_id); const secs = groupsOf(fam.children);
  const [direct, groups] = await Promise.all([
    ids.length ? supabaseAdmin.from("chat_threads").select("id, title, subtitle, kind, section_id").eq("institution_id", inst).in("id", ids) : Promise.resolve({ data: [], error: null }),
    secs.length ? supabaseAdmin.from("chat_threads").select("id, title, subtitle, kind, section_id").eq("institution_id", inst).eq("kind", "group").in("section_id", secs).ilike("title", "% parents") : Promise.resolve({ data: [], error: null }),
  ]);
  const all = [...((check(direct) ?? []) as Thread[]), ...((check(groups) ?? []) as Thread[])];
  return [...new Map(all.map((t) => [t.id, t])).values()];
}
/** The other side of each direct thread. */
async function teacherOfThreads(ids: string[]) {
  if (!ids.length) return new Map<string, { id: string; name: string }>();
  const rows = (check(await supabaseAdmin.from("chat_members").select("thread_id, profile_id, who:profile_id(first_name, last_name)").in("thread_id", ids).not("profile_id", "is", null)) ?? []) as unknown as { thread_id: string; profile_id: string; who: { first_name: string; last_name: string } | { first_name: string; last_name: string }[] | null }[];
  return new Map(rows.map((r) => { const w = one(r.who); return [r.thread_id, { id: r.profile_id, name: w ? `${w.first_name} ${w.last_name}`.trim() : "Teacher" }]; }));
}
export async function chats(inst: string, me: string) {
  const fam = await family(inst, me);
  const threads = await myThreads(inst, me, fam);
  const [last, who, teachers] = await Promise.all([
    threads.length ? supabaseAdmin.from("chat_messages").select("thread_id, body, file_name, created_at").eq("institution_id", inst).in("thread_id", threads.map((t) => t.id)).order("created_at", { ascending: false }).limit(1000) : Promise.resolve({ data: [], error: null }),
    teacherOfThreads(threads.filter((t) => t.kind === "direct").map((t) => t.id)),
    Promise.all(fam.children.map((c) => teachersOf(inst, c).then((l) => l.map((t) => ({ ...t, child: c.first_name, class_label: c.class_label }))))),
  ]);
  const L = (check(last) ?? []) as { thread_id: string; body: string; file_name: string | null; created_at: string }[];
  const items = threads.map((t) => { const l = L.find((x) => x.thread_id === t.id); const other = who.get(t.id); return { id: t.id, teacher_id: other?.id ?? "", title: t.kind === "direct" ? other?.name ?? t.title : t.title, subtitle: t.subtitle, group: t.kind !== "direct", last: l ? l.body || l.file_name || "" : "", at: l?.created_at ?? "" }; });
  const have = new Set(items.map((i) => i.teacher_id));
  // every teacher of the children can be written to, even before the first message
  for (const t of teachers.flat()) if (!have.has(t.id)) { have.add(t.id); items.push({ id: "", teacher_id: t.id, title: t.name, subtitle: `${t.role}, ${t.class_label}`, group: false, last: "", at: "" }); }
  return { items: items.sort((a, b) => b.at.localeCompare(a.at)) };
}
async function openThread(inst: string, me: string, threadId: string) {
  const fam = await family(inst, me);
  const t = (await myThreads(inst, me, fam)).find((x) => x.id === uid.parse(threadId));
  if (!t) throw new HttpError(404, "Chat not found.");
  return { fam, t };
}
export async function chatMessages(inst: string, me: string, threadId: string) {
  const { fam, t } = await openThread(inst, me, threadId);
  const rows = (check(await supabaseAdmin.from("chat_messages").select("id, body, file_name, created_at, sender_guardian_id, who:sender_profile_id(first_name, last_name)").eq("thread_id", t.id).eq("institution_id", inst).order("created_at").limit(500)) ?? []) as unknown as { id: string; body: string; file_name: string | null; created_at: string; sender_guardian_id: string | null; who: { first_name: string; last_name: string } | { first_name: string; last_name: string }[] | null }[];
  // in a class group other parents are not named
  return { messages: rows.map((r) => { const w = one(r.who); const mine = !!r.sender_guardian_id && fam.guardianIds.includes(r.sender_guardian_id); return { id: r.id, mine, from: mine ? "You" : w ? `${w.first_name} ${w.last_name}`.trim() : "A parent", body: r.body, file: r.file_name ?? "", at: r.created_at }; }) };
}
export async function sendChat(inst: string, me: string, input: unknown) {
  const i = z.object({ thread_id: uid.optional(), teacher_id: uid.optional(), body: txt(2000).min(1, "Write a message.") }).strict().parse(input);
  let threadId = i.thread_id ?? "";
  let fam: Family;
  if (threadId) {
    const o = await openThread(inst, me, threadId); fam = o.fam;
    if (o.t.kind !== "direct") {
      const rules = check(await supabaseAdmin.from("chat_rules").select("groups_announcement_only").eq("institution_id", inst).maybeSingle()) as { groups_announcement_only: boolean } | null;
      if (rules?.groups_announcement_only ?? true) throw new HttpError(403, "Only teachers post in class groups. Message the teacher directly.");
    }
  } else {
    fam = await family(inst, me);
    if (!i.teacher_id) throw new HttpError(400, "Choose the teacher.");
    let found: { name: string; child: Child; role: string } | null = null;
    for (const c of fam.children) { const t = (await teachersOf(inst, c)).find((x) => x.id === i.teacher_id); if (t) { found = { name: t.name, child: c, role: t.role }; break; } }
    if (!found) throw new HttpError(404, "That teacher does not teach your child.");
    const existing = await myThreads(inst, me, fam);
    const who = await teacherOfThreads(existing.filter((t) => t.kind === "direct").map((t) => t.id));
    threadId = [...who].find(([, t]) => t.id === i.teacher_id)?.[0] ?? "";
    if (!threadId) {
      const made = check(await supabaseAdmin.from("chat_threads").insert({ institution_id: inst, kind: "direct", title: `${fam.guardian.full_name} (${found.child.first_name})`.slice(0, 120), subtitle: `${found.role}, ${found.child.class_label}`.slice(0, 160) }).select("id").single()) as { id: string };
      check(await supabaseAdmin.from("chat_members").insert([{ thread_id: made.id, profile_id: i.teacher_id, guardian_id: null }, { thread_id: made.id, profile_id: null, guardian_id: fam.guardian.id }]).select("id"));
      threadId = made.id;
    }
  }
  const since = new Date(Date.now() - 3600000).toISOString();
  const recent = (check(await supabaseAdmin.from("chat_messages").select("id").eq("institution_id", inst).in("sender_guardian_id", fam.guardianIds).gte("created_at", since).limit(60)) ?? []) as unknown[];
  if (recent.length >= 60) throw new HttpError(429, "That is a lot of messages in one hour. Please try again later.");
  check(await supabaseAdmin.from("chat_messages").insert({ institution_id: inst, thread_id: threadId, sender_guardian_id: fam.guardian.id, body: i.body }).select("id"));
  return { ok: true, thread_id: threadId };
}
export async function sharedFiles(inst: string, me: string) {
  const fam = await family(inst, me);
  const threads = await myThreads(inst, me, fam);
  if (!threads.length) return { items: [] };
  const [rows, who] = await Promise.all([
    supabaseAdmin.from("chat_messages").select("id, thread_id, file_name, created_at, who:sender_profile_id(first_name, last_name)").eq("institution_id", inst).in("thread_id", threads.map((t) => t.id)).not("file_name", "is", null).order("created_at", { ascending: false }).limit(200),
    teacherOfThreads(threads.filter((t) => t.kind === "direct").map((t) => t.id)),
  ]);
  return { items: ((check(rows) ?? []) as unknown as { id: string; thread_id: string; file_name: string; created_at: string; who: { first_name: string; last_name: string } | { first_name: string; last_name: string }[] | null }[]).map((r) => { const w = one(r.who); const t = threads.find((x) => x.id === r.thread_id)!; return { id: r.id, file: r.file_name, by: w ? `${w.first_name} ${w.last_name}`.trim() : "A parent", in: t.kind === "direct" ? who.get(t.id)?.name ?? t.title : t.title, at: r.created_at }; }) };
}

// ═════════════ surveys ═════════════
const AUDIENCE = ["Parents", "Students and parents"];
interface Survey { id: string; title: string; anonymous: boolean; opens_on: string; closes_on: string }
async function surveysFor(inst: string) {
  return (check(await supabaseAdmin.from("surveys").select("id, title, anonymous, opens_on, closes_on").eq("institution_id", inst).in("audience", AUDIENCE).eq("kind", "Survey").eq("scheduled", true).lte("opens_on", today()).order("closes_on", { ascending: false }).limit(50)) ?? []) as Survey[];
}
export async function surveys(inst: string, me: string) {
  await family(inst, me);
  const [list, done] = await Promise.all([surveysFor(inst), supabaseAdmin.from("survey_participation").select("survey_id").eq("profile_id", me).limit(500)]);
  const D = new Set(((check(done) ?? []) as { survey_id: string }[]).map((d) => d.survey_id));
  return { items: list.map((s) => ({ ...s, status: s.closes_on < today() ? "Closed survey" : D.has(s.id) ? "Answered" : "Open" })) };
}
async function surveyById(inst: string, me: string, id: string) {
  await family(inst, me);
  const s = (await surveysFor(inst)).find((x) => x.id === uid.parse(id));
  if (!s) throw new HttpError(404, "Survey not found.");
  return s;
}
const questionsOf = async (id: string) => (check(await supabaseAdmin.from("survey_questions").select("id, position, text, kind, options").eq("survey_id", id).order("position")) ?? []) as { id: string; position: number; text: string; kind: string; options: string }[];
export async function surveyForm(inst: string, me: string, id: string) {
  const s = await surveyById(inst, me, id);
  const q = await questionsOf(s.id);
  const base = { id: s.id, title: s.title, anonymous: s.anonymous, closed: s.closes_on < today() };
  if (!base.closed) return { ...base, questions: q.map((x) => ({ id: x.id, text: x.text, kind: x.kind, options: x.options.split("|").filter(Boolean) })), results: null };
  // results of a closed survey: counts and averages only, never who said what or the written answers
  const responses = (check(await supabaseAdmin.from("survey_responses").select("id").eq("survey_id", s.id).limit(5000)) ?? []) as { id: string }[];
  const answers = (responses.length >= 5 ? check(await supabaseAdmin.from("survey_answers").select("question_id, rating, choice").in("question_id", q.map((x) => x.id)).limit(50000)) : []) as { question_id: string; rating: number | null; choice: string | null }[];
  return {
    ...base, questions: [], results: responses.length < 5 ? [] : q.filter((x) => x.kind !== "Written answer").map((x) => {
      const a = answers.filter((y) => y.question_id === x.id);
      if (x.kind === "Rating 1 – 5") { const r = a.map((y) => y.rating).filter((n): n is number => n !== null); return { text: x.text, summary: r.length ? `Average ${(r.reduce((m, n) => m + n, 0) / r.length).toFixed(1)} out of 5 (${r.length} answers)` : "No answers" }; }
      return { text: x.text, summary: x.options.split("|").filter(Boolean).map((o) => `${o}: ${a.filter((y) => y.choice === o).length}`).join(" · ") };
    }),
  };
}
export async function answerSurvey(inst: string, me: string, id: string, input: unknown) {
  const i = z.object({ answers: z.array(z.object({ question_id: uid, rating: z.number().int().min(1).max(5).optional(), choice: txt(80).optional(), text: txt(1000).optional() }).strict()).min(1).max(60) }).strict().parse(input);
  const s = await surveyById(inst, me, id);
  if (s.closes_on < today()) throw new HttpError(409, "This survey has closed.");
  if (check(await supabaseAdmin.from("survey_participation").select("survey_id").eq("survey_id", s.id).eq("profile_id", me).maybeSingle())) throw new HttpError(409, "You have already answered this survey.");
  const Q = new Map((await questionsOf(s.id)).map((x) => [x.id, x]));
  const rows = i.answers.map((a) => {
    const d = Q.get(a.question_id);
    if (!d) throw new HttpError(400, "One of the questions is not part of this survey.");
    if (d.kind === "Rating 1 – 5" && !a.rating) throw new HttpError(400, "Rate every question.");
    if (d.kind === "Multiple choice" && (!a.choice || !d.options.split("|").includes(a.choice))) throw new HttpError(400, "Choose one of the options.");
    return { question_id: a.question_id, rating: d.kind === "Rating 1 – 5" ? a.rating : null, choice: d.kind === "Multiple choice" ? a.choice : null, answer_text: d.kind === "Written answer" ? a.text || null : null };
  });
  // the participation row is written first: it is what stops a second answer
  check(await supabaseAdmin.from("survey_participation").insert({ survey_id: s.id, profile_id: me }).select("survey_id"));
  const r = check(await supabaseAdmin.from("survey_responses").insert({ survey_id: s.id, group_label: "Parents", respondent_id: s.anonymous ? null : me }).select("id").single()) as { id: string };
  check(await supabaseAdmin.from("survey_answers").insert(rows.map((x) => ({ ...x, response_id: r.id }))).select("response_id"));
  return { ok: true };
}

// ═════════════ events: replies, registrations and volunteering ═════════════
interface SchoolEvent { id: string; title: string; event_date: string; for_label: string; etype: string; join_mode: string; registered: number; capacity: number | null }
async function eventsFor(inst: string, child: Child) {
  const rows = (check(await supabaseAdmin.from("event_mgmt").select("id, title, event_date, for_label, etype, join_mode, registered, capacity").eq("institution_id", inst).gte("event_date", today()).order("event_date").limit(200)) ?? []) as SchoolEvent[];
  return rows.filter((e) => forFamily(e.for_label, [child]));
}
const isRsvp = (e: SchoolEvent) => /rsvp|invit|open to all/i.test(e.join_mode);
export async function schoolEvents(inst: string, me: string, studentId?: unknown) {
  const { fam, child } = await childOf(inst, me, studentId);
  const [events, replies] = await Promise.all([eventsFor(inst, child), supabaseAdmin.from("parent_event_replies").select("event_id, student_id, reply, replied_at, event_mgmt:event_id(title, event_date)").eq("institution_id", inst).in("student_id", fam.children.map((c) => c.id)).order("replied_at", { ascending: false }).limit(200)]);
  if (replies.error && !notThere(replies.error)) check(replies);
  const R = ((replies.data ?? []) as unknown as { event_id: string; student_id: string; reply: string; replied_at: string; event_mgmt: { title: string; event_date: string } | { title: string; event_date: string }[] | null }[]);
  const helping = (check(await supabaseAdmin.from("event_volunteers").select("id, role, status, student_label, event_mgmt:event_id(title, event_date)").eq("institution_id", inst).eq("name", fam.guardian.full_name.slice(0, 80)).limit(100)) ?? []) as unknown as { id: string; role: string; status: string; student_label: string; event_mgmt: { title: string; event_date: string } | { title: string; event_date: string }[] | null }[];
  // volunteer rows carry names, so only the ones labelled with this family's children are listed
  const volunteering = helping.map((v) => ({ v, kid: fam.children.find((c) => v.student_label === `${c.first_name} · ${c.class_label}`.slice(0, 80)) })).filter((x) => x.kid)
    .map(({ v, kid }) => ({ id: v.id, title: one(v.event_mgmt)?.title ?? "Event", date: one(v.event_mgmt)?.event_date ?? "", child: kid!.name, reply: `Volunteer · ${v.status}`, details: v.role, on: "" }));
  return {
    can_reply: !replies.error,
    items: events.map((e) => ({ id: e.id, title: e.title, date: e.event_date, type: e.etype, for_label: e.for_label, how: e.join_mode, rsvp: isRsvp(e), left: e.capacity === null ? null : Math.max(0, e.capacity - e.registered), reply: R.find((r) => r.event_id === e.id && r.student_id === child.id)?.reply ?? "" })),
    mine: [...volunteering, ...R.map((r) => ({ details: "", id: `${r.event_id}:${r.student_id}`, title: one(r.event_mgmt)?.title ?? "Event", date: one(r.event_mgmt)?.event_date ?? "", child: fam.children.find((c) => c.id === r.student_id)?.name ?? "", reply: r.reply, on: r.replied_at }))].sort((a, b) => b.date.localeCompare(a.date)),
  };
}
export async function replyEvent(inst: string, me: string, input: unknown) {
  const i = z.object({ student_id: uid, event_id: uid, reply: z.enum(["Coming", "Not coming", "Registered"]) }).strict().parse(input);
  const { child } = await childOf(inst, me, i.student_id);
  const e = (await eventsFor(inst, child)).find((x) => x.id === i.event_id);
  if (!e) throw new HttpError(404, "That event is not open to this child.");
  if (isRsvp(e) === (i.reply === "Registered")) throw new HttpError(400, "That reply does not fit this event.");
  const cur = await supabaseAdmin.from("parent_event_replies").select("reply").eq("event_id", e.id).eq("student_id", child.id).maybeSingle();
  if (notThere(cur.error)) throw new HttpError(503, NOT_ON);
  const before = (check(cur) as { reply: string } | null)?.reply ?? "";
  const counts = (r: string) => r === "Coming" || r === "Registered";
  const change = Number(counts(i.reply)) - Number(counts(before));
  if (change > 0 && e.capacity !== null && e.registered >= e.capacity) throw new HttpError(409, "No places are left.");
  check(await supabaseAdmin.from("parent_event_replies").upsert({ institution_id: inst, event_id: e.id, student_id: child.id, reply: i.reply, created_by: me, replied_at: new Date().toISOString() }, { onConflict: "event_id,student_id" }).select("event_id"));
  if (change) check(await supabaseAdmin.from("event_mgmt").update({ registered: Math.max(0, e.registered + change) }).eq("id", e.id).eq("institution_id", inst).select("id"));
  return { ok: true };
}
export const VOLUNTEER = ["Food stall", "Registration desk", "Stage and decoration", "Games and sports", "Photography", "First aid"] as const;
export async function volunteer(inst: string, me: string, input: unknown) {
  const i = z.object({ student_id: uid, event_id: uid, role: z.enum(VOLUNTEER) }).strict().parse(input);
  const { fam, child } = await childOf(inst, me, i.student_id);
  const e = (await eventsFor(inst, child)).find((x) => x.id === i.event_id);
  if (!e) throw new HttpError(404, "That event is not open to this child.");
  const name = fam.guardian.full_name.slice(0, 80);
  const label = `${child.first_name} · ${child.class_label}`.slice(0, 80);
  if ((check(await supabaseAdmin.from("event_volunteers").select("id").eq("institution_id", inst).eq("event_id", e.id).eq("name", name).eq("student_label", label).limit(1)) as unknown[]).length) throw new HttpError(409, "You have already offered to help at this event.");
  check(await supabaseAdmin.from("event_volunteers").insert({ institution_id: inst, event_id: e.id, name, student_label: label, role: i.role }).select("id"));
  return { ok: true };
}

// ═════════════ notifications and what a parent wants to hear about ═════════════
export const NOTIFY = [
  ["absence", "Absence alerts", "SMS when a child is marked absent"], ["fees", "Fee reminders", "SMS and email before the due date"], ["homework", "Homework", "App notification when homework is set"],
  ["marks", "Marks and report cards", "Email and app"], ["bus", "Bus updates", "SMS when the bus is late"],
] as const;
export async function notifySettings(inst: string, me: string) {
  const fam = await family(inst, me);
  const [sent, pref] = await Promise.all([
    supabaseAdmin.from("parent_messages").select("id, subject, kind, sent_on, status").eq("institution_id", inst).in("guardian_id", fam.guardianIds).eq("kind", "notification").order("sent_on", { ascending: false }).limit(100),
    supabaseAdmin.from("parent_notify_prefs").select("prefs, language").eq("profile_id", me).eq("institution_id", inst).maybeSingle(),
  ]);
  if (pref.error && !notThere(pref.error)) check(pref);
  const saved = (pref.data as { prefs: Record<string, boolean>; language: string } | null);
  return {
    can_save: !pref.error,
    items: ((check(sent) ?? []) as { id: string; subject: string; sent_on: string; status: string }[]).map((m) => ({ id: m.id, title: m.subject, date: m.sent_on, status: m.status })),
    settings: NOTIFY.map(([key, label, about]) => ({ key, label, about, on: saved?.prefs?.[key] ?? true })),
    language: saved?.language ?? "English",
  };
}
export async function saveNotifySettings(inst: string, me: string, input: unknown) {
  const i = z.object({ prefs: z.object(Object.fromEntries(NOTIFY.map(([k]) => [k, z.boolean()]))).strict(), language: z.enum(["English", "Hindi", "Telugu"]) }).strict().parse(input);
  await family(inst, me);
  const had = (await supabaseAdmin.from("parent_notify_prefs").select("prefs").eq("profile_id", me).eq("institution_id", inst).maybeSingle()).data as { prefs?: Record<string, unknown> } | null;
  const r = await supabaseAdmin.from("parent_notify_prefs").upsert({ profile_id: me, institution_id: inst, prefs: { ...had?.prefs, ...i.prefs }, language: i.language, updated_at: new Date().toISOString() }, { onConflict: "profile_id" }).select("profile_id");
  if (notThere(r.error)) throw new HttpError(503, NOT_ON);
  check(r);
  return { ok: true };
}
