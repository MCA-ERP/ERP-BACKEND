import { randomUUID } from "crypto";
import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { checkUploadLimits, privateLink } from "../../lib/private-files";
import { visitorAction, visitors } from "../school/campus.service";
import { staffList } from "../school/attendance2.service";
import { gateNow, gateToday, soft } from "../school/gate-shared";

/**
 * Visitors at the gate: check in, who is on campus, the register and the watch list. The same `visitors` records as the
 * School Admin's Visitor Management module; purposes, ID types and check-out are that module's.
 */
export const BADGES = 20;
export const OVERSTAY_MIN = 120;
const uid = z.string().uuid("Invalid id.");

export const badgeLabel = (n: number | null | undefined) => (n ? `V-${String(n).padStart(2, "0")}` : "");
/** The lowest badge nobody inside is wearing; null when all are out. */
export function nextBadge(used: (number | null)[]): number | null {
  const taken = new Set(used);
  for (let n = 1; n <= BADGES; n++) if (!taken.has(n)) return n;
  return null;
}
const mins = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
/** Inside for more than two hours, or since an earlier day. */
export const overstaying = (visitDate: string, inTime: string | null, today: string, now: string) => visitDate < today || (!!inTime && mins(now) - mins(inTime) > OVERSTAY_MIN);

export const digits10 = (s: string) => s.replace(/\D/g, "").slice(-10);
export const plainName = (s: string) => s.toLowerCase().replace(/^(mr|mrs|ms|miss|dr)\.?\s+/i, "").replace(/[^a-zऀ-ॿఀ-౿]+/g, " ").trim();

export interface Watch { id: string; name: string; mobile: string; reason: string; status: string; added_on: string }
/** "blocked": the mobile number of an approved entry. "possible": the same name, or a mobile still waiting for approval. */
export function watchMatch(list: Watch[], name: string, mobile: string): { level: "blocked" | "possible"; entry: Watch } | null {
  const live = list.filter((w) => w.status !== "Rejected");
  const m = digits10(mobile); const n = plainName(name);
  const byMobile = m.length === 10 ? live.filter((w) => digits10(w.mobile) === m) : [];
  const hard = byMobile.find((w) => w.status === "Watch list");
  if (hard) return { level: "blocked", entry: hard };
  const soft_ = byMobile[0] ?? (n ? live.find((w) => plainName(w.name) === n) : undefined);
  return soft_ ? { level: "possible", entry: soft_ } : null;
}
export async function watchEntries(inst: string): Promise<Watch[]> {
  return soft<Watch>(await supabaseAdmin.from("gate_watchlist").select("id, name, mobile, reason, status, added_on").eq("institution_id", inst).order("added_on", { ascending: false }).limit(2000));
}
/** Stops the desk when the person is on the watch list. A name-only match goes ahead only when the guard says it is someone else. */
export async function screen(inst: string, name: string, mobile: string, confirmed: boolean) {
  const hit = watchMatch(await watchEntries(inst), name, mobile);
  if (!hit) return;
  if (hit.level === "blocked") throw new HttpError(409, `Stop: this mobile number is on the watch list (${hit.entry.name} · ${hit.entry.reason}). Do not let them in; call the Principal.`);
  if (!confirmed) throw new HttpError(409, `Possible watch list match: ${hit.entry.name} · ${hit.entry.reason}${hit.entry.status === "Pending approval" ? " (waiting for the Principal)" : ""}. Check the ID before going on.`);
}

export interface Row {
  id: string; visit_date: string; name: string; purpose: string; details: string; meeting: string; id_type: string; id_last4: string; in_time: string | null; out_time: string | null; status: string;
  mobile: string; company: string; vehicle_no: string; party: number; host_id: string | null; badge_no: number | null; pass_code: string | null; photo_path: string | null;
}
const COLS = "id, visit_date, name, purpose, details, meeting, id_type, id_last4, in_time, out_time, status, mobile, company, vehicle_no, party, host_id, badge_no, pass_code, photo_path";
const PLAIN = "id, visit_date, name, purpose, details, meeting, id_type, id_last4, in_time, out_time, status";
/** The school's visits, newest first (without the gate's own columns until migration 127 is applied). */
export async function rows(inst: string, only?: { status?: string; date?: string }): Promise<Row[]> {
  const run = async (cols: string) => {
    let q = supabaseAdmin.from("visitors").select(cols).eq("institution_id", inst);
    if (only?.status) q = q.eq("status", only.status);
    if (only?.date) q = q.eq("visit_date", only.date);
    return q.order("visit_date", { ascending: false }).order("in_time", { ascending: false, nullsFirst: true }).limit(3000);
  };
  let r = await run(COLS);
  if (r.error && /does not exist|schema cache/i.test(r.error.message)) r = await run(PLAIN);
  return (check(r) as unknown as Partial<Row>[]).map((x) => ({ mobile: "", company: "", vehicle_no: "", party: 1, host_id: null, badge_no: null, pass_code: null, photo_path: null, ...x })) as Row[];
}
/** A visit as the screens show it: the photo path stays on the server. */
export const shown = ({ photo_path, ...v }: Row) => ({ ...v, badge: badgeLabel(v.badge_no), has_photo: !!photo_path, id_masked: v.id_type ? `${v.id_type}${v.id_last4 ? ` ••${v.id_last4}` : ""}` : "" });

export interface Expected { source: "visitor" | "appointment"; id: string; name: string; mobile: string; meeting: string; host_id: string; time: string; purpose: string; details: string; pass_code: string; status: string }
/** Who is expected today: visits the office approved, and today's front-office appointments. */
export async function expectedToday(inst: string): Promise<Expected[]> {
  const today = gateToday();
  const [v, a] = await Promise.all([
    rows(inst, { status: "Approved", date: today }),
    supabaseAdmin.from("fo_appointments").select("id, code, with_whom, visitor, purpose, appt_time, status").eq("institution_id", inst).eq("appt_date", today).in("status", ["Pending", "Confirmed"]).order("appt_time").limit(200),
  ]);
  const A = check(a) as { id: string; code: string; with_whom: string; visitor: string; purpose: string; appt_time: string | null }[];
  return [
    ...v.map((x) => ({ source: "visitor" as const, id: x.id, name: x.name, mobile: x.mobile, meeting: x.meeting, host_id: x.host_id ?? "", time: x.in_time ?? "", purpose: x.purpose, details: x.details, pass_code: x.pass_code ?? "", status: "Expected" })),
    ...A.map((x) => ({ source: "appointment" as const, id: x.id, name: x.visitor, mobile: "", meeting: x.with_whom, host_id: "", time: x.appt_time?.slice(0, 5) ?? "", purpose: x.purpose, details: "", pass_code: x.code, status: "Expected" })),
  ].sort((p, q) => (p.time || "99").localeCompare(q.time || "99"));
}

export async function checkInDesk(inst: string) {
  const [lists, staff, inside, expected] = await Promise.all([visitors(inst), staffList(inst), rows(inst, { status: "Checked in" }), expectedToday(inst)]);
  return {
    date: gateToday(), time: gateNow(), purposes: lists.purposes, id_types: lists.id_types,
    staff: staff.map((s) => ({ id: s.id, name: s.name, department: s.department })),
    next_badge: badgeLabel(nextBadge(inside.map((x) => x.badge_no))), expected,
  };
}

const checkInBody = (purposes: string[], idTypes: string[]) => z.object({
  name: z.string().trim().min(2, "Enter the visitor's full name.").max(80),
  mobile: z.string().trim().max(20).refine((s) => /^\+?[\d\s-]+$/.test(s) && digits10(s).length === 10, "Enter a 10-digit mobile number."),
  purpose: z.enum(purposes as [string, ...string[]]),
  details: z.string().trim().max(200).optional(),
  host_id: uid,
  id_type: z.enum(idTypes as [string, ...string[]]),
  // only the last four characters are ever accepted, so a full ID number cannot be stored by mistake
  id_last4: z.string().trim().regex(/^(\d{4}|[A-Za-z0-9]{3})$/, "Give only the last 4 digits of the ID."),
  company: z.string().trim().max(80).optional(),
  vehicle_no: z.string().trim().max(20).optional(),
  party: z.number().int().min(1).max(50),
  expected: z.object({ source: z.enum(["visitor", "appointment"]), id: uid }).strict().optional(),
  not_listed_person: z.boolean().optional(),
}).strict();

/** Check in: the watch list is checked, a badge is given and the person being met is told (their portal's bell). */
export async function checkIn(inst: string, me: string, input: unknown) {
  const lists = await visitors(inst);
  const i = checkInBody(lists.purposes, lists.id_types).parse(input);
  const host = (await staffList(inst)).find((s) => s.id === i.host_id);
  if (!host) throw new HttpError(404, "Choose who they are meeting.");
  await screen(inst, i.name, i.mobile, !!i.not_listed_person);
  const today = gateToday(); const now = gateNow();
  const inside = await rows(inst, { status: "Checked in" });
  if (inside.some((x) => x.visit_date === today && digits10(x.mobile) === digits10(i.mobile) && plainName(x.name) === plainName(i.name))) throw new HttpError(409, "This visitor is already checked in.");
  const fields = { visit_date: today, name: i.name, mobile: i.mobile, purpose: i.purpose, details: i.details ?? "", meeting: host.name, host_id: host.id, id_type: i.id_type, id_last4: i.id_last4, company: i.company ?? "", vehicle_no: (i.vehicle_no ?? "").toUpperCase(), party: i.party, in_time: now, status: "Checked in" };

  if (i.expected?.source === "appointment") {
    const a = check(await supabaseAdmin.from("fo_appointments").select("id").eq("id", i.expected.id).eq("institution_id", inst).eq("appt_date", today).in("status", ["Pending", "Confirmed"]).maybeSingle());
    if (!a) throw new HttpError(409, "That appointment is no longer waiting.");
  }
  const used = inside.map((x) => x.badge_no);
  let saved: { id: string } | null = null; let badge: number | null = null;
  // another desk may take the same badge in the same moment: the database refuses it and the next one is tried
  for (let tries = 0; tries < 3 && !saved; tries++) {
    badge = nextBadge(used);
    if (!badge) throw new HttpError(409, `All ${BADGES} visitor badges are in use. Check someone out first.`);
    const q = i.expected?.source === "visitor"
      ? supabaseAdmin.from("visitors").update({ ...fields, badge_no: badge }).eq("id", i.expected.id).eq("institution_id", inst).eq("status", "Approved").select("id")
      : supabaseAdmin.from("visitors").insert({ institution_id: inst, ...fields, badge_no: badge, created_by: me }).select("id");
    const r = await q;
    if (r.error?.code === "23505") { used.push(badge); continue; }
    const list = check(r) as { id: string }[];
    if (!list.length) throw new HttpError(409, "That expected visit is no longer waiting.");
    saved = list[0];
  }
  if (!saved) throw new HttpError(409, "The badge could not be given. Try again.");
  if (i.expected?.source === "appointment") check(await supabaseAdmin.from("fo_appointments").update({ status: "Completed" }).eq("id", i.expected.id).eq("institution_id", inst).select("id"));
  return { id: saved.id, badge: badgeLabel(badge), meeting: host.name, in_time: now };
}

export async function inCampus(inst: string) {
  const today = gateToday(); const now = gateNow();
  const [inside, day] = await Promise.all([rows(inst, { status: "Checked in" }), rows(inst, { date: today })]);
  const items = inside.map((v) => ({ ...shown(v), overstaying: overstaying(v.visit_date, v.in_time, today, now) })).sort((a, b) => `${a.visit_date}${a.in_time}`.localeCompare(`${b.visit_date}${b.in_time}`));
  const came = day.filter((v) => !!v.in_time);
  return {
    items, in_campus: items.length, people: items.reduce((n, v) => n + v.party, 0), overstaying: items.filter((v) => v.overstaying).length,
    today: came.length, since: came.map((v) => v.in_time!).sort()[0] ?? "", badges_free: BADGES - new Set(items.map((v) => v.badge_no).filter(Boolean)).size, badges: BADGES,
  };
}
export async function checkOut(inst: string, id: string) {
  return visitorAction(inst, uid.parse(id), { action: "check_out" });
}
export async function register(inst: string) {
  const [all, lists] = await Promise.all([rows(inst), visitors(inst)]);
  return { purposes: lists.purposes, items: all.filter((v) => !!v.in_time).map(shown) };
}

// ═════════════ visitor photos (private) ═════════════
export const MAX_PHOTO = 2 * 1024 * 1024;
const BUCKET = "visitor-photos";
/** The photo's type judged from its first bytes, and its size. */
export function checkPhoto(mime: string, data: Buffer): { ext: "jpg" | "png"; mime: string } {
  if (!data?.length) throw new HttpError(400, "Take or choose a photo first.");
  if (data.length > MAX_PHOTO) throw new HttpError(413, "The photo is larger than 2 MB.");
  if (mime === "image/jpeg" && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return { ext: "jpg", mime };
  if (mime === "image/png" && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ext: "png", mime };
  throw new HttpError(415, "Upload a JPG or PNG photo.");
}
async function ownVisitor(inst: string, id: string) {
  const v = check(await supabaseAdmin.from("visitors").select("id, photo_path, status").eq("id", uid.parse(id)).eq("institution_id", inst).maybeSingle()) as { id: string; photo_path: string | null; status: string } | null;
  if (!v) throw new HttpError(404, "Visitor not found.");
  return v;
}
export async function savePhoto(inst: string, id: string, mime: string, data: Buffer) {
  const sig = checkPhoto(mime, data);
  await checkUploadLimits(sig.ext, data.length);
  const v = await ownVisitor(inst, id);
  if (v.status !== "Checked in") throw new HttpError(409, "A photo is taken while the visitor is at the gate.");
  const made = await supabaseAdmin.storage.createBucket(BUCKET, { public: false, fileSizeLimit: MAX_PHOTO });
  if (made.error && !/already exists|duplicate/i.test(made.error.message)) throw new HttpError(503, "Photo storage is not available right now.");
  const path = `${inst}/${v.id}/${randomUUID()}.${sig.ext}`;
  if ((await supabaseAdmin.storage.from(BUCKET).upload(path, data, { contentType: sig.mime, upsert: false })).error) throw new HttpError(502, "Could not store the photo. Please try again.");
  check(await supabaseAdmin.from("visitors").update({ photo_path: path }).eq("id", v.id).eq("institution_id", inst).select("id"));
  if (v.photo_path) await supabaseAdmin.storage.from(BUCKET).remove([v.photo_path]);
  return { ok: true };
}
export async function photoLink(inst: string, id: string) {
  const v = await ownVisitor(inst, id);
  if (!v.photo_path) throw new HttpError(404, "No photo was taken.");
  return privateLink(BUCKET, v.photo_path);
}

// ═════════════ watch list ═════════════
export async function watchList(inst: string) {
  return { items: (await watchEntries(inst)).filter((w) => w.status !== "Rejected") };
}
export async function addWatch(inst: string, me: string, input: unknown) {
  const i = z.object({
    name: z.string().trim().min(2, "Enter the name.").max(80),
    mobile: z.string().trim().max(20).refine((s) => !s || (/^\+?[\d\s-]+$/.test(s) && digits10(s).length === 10), "Enter a 10-digit mobile number, or leave it empty.").optional(),
    reason: z.string().trim().min(3, "Give the reason.").max(200),
  }).strict().parse(input);
  const have = await watchEntries(inst);
  if (have.some((w) => w.status !== "Rejected" && plainName(w.name) === plainName(i.name) && digits10(w.mobile) === digits10(i.mobile ?? ""))) throw new HttpError(409, "That person is already listed or waiting for approval.");
  check(await supabaseAdmin.from("gate_watchlist").insert({ institution_id: inst, name: i.name, mobile: i.mobile ?? "", reason: i.reason, added_by: me }).select("id"));
  return { ok: true };
}
/** The Principal's decision on a waiting entry. */
export async function decideWatch(inst: string, me: string, id: string, action: "approve" | "reject") {
  const r = check(await supabaseAdmin.from("gate_watchlist").update({ status: action === "approve" ? "Watch list" : "Rejected", decided_by: me, decided_at: new Date().toISOString() }).eq("id", uid.parse(id)).eq("institution_id", inst).eq("status", "Pending approval").select("id")) as unknown[];
  if (!r.length) throw new HttpError(409, "That was already decided.");
  return { ok: true };
}
