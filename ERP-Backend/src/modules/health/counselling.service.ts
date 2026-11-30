import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import * as h2 from "../school/health2.service";
import { staffList } from "../school/attendance2.service";
import { whoAmI } from "../teacher/teacher.service";
import { COUNSELLOR, NURSE, need132, ready132, today, withoutNote } from "./health-rules";
import { SUBJECT, tellFamily, type Sender } from "./health-notify";
import { enrolled, one, parentRequests, student } from "./health-data";

/**
 * Counselling. The counsellor reads what a session is about and every note. The school nurse sees that a student is
 * being supported (when, who referred them, progress), never what was said unless the counsellor shares a note.
 * Nobody else reaches any of it from the health desk.
 */
const uid = z.string().uuid("Invalid id.");
const iso = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose the date.");
const when = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, "Pick a date and time.");
export const TOPICS = ["Studies and exam stress", "Friendships and behaviour", "Career guidance", "Something at home", "Other"] as const;
export const PROGRESS = ["Improving", "Steady", "Watch"] as const;

export function noteReader(role: string): "all" | "shared" {
  if (role === COUNSELLOR) return "all";
  if (role === NURSE) return "shared";
  throw new HttpError(403, "Counselling notes are private to the school counsellor.");
}
const onlyCounsellor = (role: string) => { if (role !== COUNSELLOR) throw new HttpError(403, "Only the school counsellor writes and shares counselling notes."); };

/** The people who can take a session: the school's counsellors, or all staff while it has none. */
async function counsellors(inst: string) {
  const staff = await staffList(inst);
  const rows = (check(await supabaseAdmin.from("user_profiles").select("first_name, last_name, roles:role_id!inner(name)").eq("institution_id", inst).eq("roles.name", COUNSELLOR).limit(20)) ?? []) as unknown as { first_name: string; last_name: string }[];
  const own = rows.map((r) => `${r.first_name} ${r.last_name}`.trim());
  return { own, choices: own.length ? own : staff.map((s) => s.name) };
}

interface Row { id: string; student_id: string; session_at: string; referred_by: string; counsellor: string; status: string; about?: string; case_code?: string; progress?: string; next_on?: string | null }
async function rows(inst: string) {
  const base = "id, student_id, session_at, referred_by, counsellor, status";
  const res = await supabaseAdmin.from("counselling_sessions").select((await ready132()) ? `${base}, about, case_code, progress, next_on` : base).eq("institution_id", inst).order("session_at", { ascending: false }).limit(3000);
  return (check(res) ?? []) as unknown as Row[];
}
async function noteCounts(inst: string, role: string) {
  const reads = noteReader(role); const out = new Map<string, number>();
  if (!(await ready132())) return out;
  let q = supabaseAdmin.from("counselling_notes").select("session_id").eq("institution_id", inst);
  if (reads === "shared") q = q.eq("shared", true);
  for (const n of (check(await q.limit(10000)) ?? []) as { session_id: string }[]) out.set(n.session_id, (out.get(n.session_id) ?? 0) + 1);
  return out;
}

// ═════════════ appointments ═════════════
export async function appointments(inst: string, role: string) {
  const full = noteReader(role) === "all";
  const [all, people, who] = await Promise.all([rows(inst), enrolled(inst), counsellors(inst)]);
  const K = new Map(people.map((p) => [p.id, p]));
  return {
    topics: [...TOPICS], counsellors: who.choices, counsellor: who.own.join(", "),
    students: people.map((p) => ({ id: p.id, name: `${p.name} · ${p.class_label}` })),
    items: all.map((s) => { const p = K.get(s.student_id); return { id: s.id, session_at: s.session_at, student: p?.name ?? "", class_label: p?.class_label ?? "", registration_no: p?.registration_no ?? "", referred_by: s.referred_by, counsellor: s.counsellor, status: s.status, about: full ? s.about ?? "" : null }; }),
  };
}
export async function book(inst: string, input: unknown) {
  const i = z.object({ student_id: uid, session_at: when, referred_by: z.string().trim().min(2, "Say who referred them.").max(60), counsellor: z.string().trim().min(2).max(80), about: z.enum(TOPICS).optional() }).strict().parse(input);
  if (i.about) await need132();
  const { about, ...session } = i;
  const made = (await h2.addSession(inst, session)) as unknown as { id: string };
  if (about) check(await supabaseAdmin.from("counselling_sessions").update({ about }).eq("id", made.id).eq("institution_id", inst).select("id"));
  return made;
}
export const mark = (inst: string, id: string, input: unknown) => h2.setSession(inst, uid.parse(id), input);

// ═════════════ session records ═════════════
export async function records(inst: string, role: string) {
  const [all, people, counts] = await Promise.all([rows(inst), enrolled(inst), noteCounts(inst, role)]);
  const K = new Map(people.map((p) => [p.id, p]));
  const done = new Map<string, Row[]>();
  for (const s of all.filter((x) => x.status === "Done")) done.set(s.student_id, [...(done.get(s.student_id) ?? []), s]);
  return {
    items: [...done.entries()].map(([id, list]) => {
      const p = K.get(id); const last = list[0]!;
      return {
        id: last.id, case_code: list.find((s) => s.case_code)?.case_code ?? "", student: p?.name ?? "", class_label: p?.class_label ?? "", registration_no: p?.registration_no ?? "",
        number: list.length, session_at: last.session_at, next_on: last.next_on ?? null, progress: last.progress ?? "",
        sessions: list.map((s) => ({ id: s.id, session_at: s.session_at, notes: counts.get(s.id) ?? 0 })),
      };
    }).sort((a, b) => b.session_at.localeCompare(a.session_at)),
  };
}
export const nextCase = (codes: string[]) => `CC-${String(Math.max(0, ...codes.map((c) => Number(c.split("-")[1]) || 0)) + 1).padStart(4, "0")}`;
/** The counsellor writes up a session: it is done, with a note, the progress and when they next meet. */
export async function record(inst: string, me: string, role: string, id: string, input: unknown) {
  onlyCounsellor(role);
  const i = z.object({ note: z.string().trim().min(2, "Write the note.").max(4000), progress: z.enum(PROGRESS), next_on: iso.nullable().optional(), shared: z.boolean().default(false) }).strict().parse(input);
  await need132();
  const s = check(await supabaseAdmin.from("counselling_sessions").select("id, student_id, status, case_code, progress").eq("id", uid.parse(id)).eq("institution_id", inst).maybeSingle()) as { id: string; student_id: string; status: string; case_code: string; progress: string } | null;
  if (!s) throw new HttpError(404, "Session not found.");
  if (s.status === "Missed" || (s.status === "Done" && s.progress)) throw new HttpError(409, "This session is already closed.");
  if (i.next_on && i.next_on < today()) throw new HttpError(400, "The next date has passed.");
  const cases = (check(await supabaseAdmin.from("counselling_sessions").select("student_id, case_code").eq("institution_id", inst).neq("case_code", "").limit(5000)) ?? []) as { student_id: string; case_code: string }[];
  const case_code = s.case_code || cases.find((c) => c.student_id === s.student_id)?.case_code || nextCase(cases.map((c) => c.case_code));
  const claim = (check(await supabaseAdmin.from("counselling_sessions").update({ status: "Done", case_code, progress: i.progress, next_on: i.next_on ?? null }).eq("id", s.id).eq("institution_id", inst).eq("status", s.status).select("id")) ?? []) as unknown[];
  if (!claim.length) throw new HttpError(409, "This session changed. Open it again.");
  check(await supabaseAdmin.from("counselling_notes").insert({ institution_id: inst, session_id: s.id, body: i.note, shared: i.shared, created_by: me }).select("id"));
  return { case_code };
}

// ═════════════ notes ═════════════
async function sessionOf(inst: string, id: string) {
  const s = check(await supabaseAdmin.from("counselling_sessions").select("id").eq("id", uid.parse(id)).eq("institution_id", inst).maybeSingle()) as { id: string } | null;
  if (!s) throw new HttpError(404, "Session not found.");
  return s;
}
export async function notes(inst: string, role: string, sessionId: string) {
  const reads = noteReader(role);
  await need132();
  const s = await sessionOf(inst, sessionId);
  let q = supabaseAdmin.from("counselling_notes").select("id, body, shared, created_at, who:created_by(first_name, last_name)").eq("institution_id", inst).eq("session_id", s.id);
  if (reads === "shared") q = q.eq("shared", true);
  type Who = { first_name: string; last_name: string };
  const list = (check(await q.order("created_at").limit(200)) ?? []) as unknown as { id: string; body: string; shared: boolean; created_at: string; who: Who | Who[] | null }[];
  return { items: list.map((n) => { const w = one(n.who); return { id: n.id, body: n.body, shared: n.shared, at: n.created_at, by: w ? `${w.first_name} ${w.last_name}`.trim() : "" }; }) };
}
export async function addNote(inst: string, me: string, role: string, sessionId: string, input: unknown) {
  onlyCounsellor(role);
  const i = z.object({ body: z.string().trim().min(2, "Write the note.").max(4000), shared: z.boolean().default(false) }).strict().parse(input);
  await need132();
  const s = await sessionOf(inst, sessionId);
  return check(await supabaseAdmin.from("counselling_notes").insert({ institution_id: inst, session_id: s.id, body: i.body, shared: i.shared, created_by: me }).select("id").single());
}
export async function shareNote(inst: string, role: string, noteId: string, input: unknown) {
  onlyCounsellor(role);
  const { shared } = z.object({ shared: z.boolean() }).strict().parse(input);
  await need132();
  const r = (check(await supabaseAdmin.from("counselling_notes").update({ shared }).eq("id", uid.parse(noteId)).eq("institution_id", inst).select("id")) ?? []) as unknown[];
  if (!r.length) throw new HttpError(404, "Note not found.");
  return { ok: true };
}

// ═════════════ referrals to specialists (the School Admin's welfare cases) ═════════════
export async function referrals(inst: string, role: string) {
  const full = noteReader(role) === "all";
  const base = "id, code, student_id, referred_to, opened_on, status";
  const [res, people] = await Promise.all([
    supabaseAdmin.from("welfare_cases").select((await ready132()) ? `${base}, why, confidential, latest_update` : base).eq("institution_id", inst).order("opened_on", { ascending: false }).order("code", { ascending: false }).limit(3000),
    enrolled(inst),
  ]);
  const K = new Map(people.map((p) => [p.id, p]));
  const list = (check(res) ?? []) as unknown as { id: string; code: string; student_id: string; referred_to: string; opened_on: string; status: string; why?: string; confidential?: boolean; latest_update?: string }[];
  return {
    students: people.map((p) => ({ id: p.id, name: `${p.name} · ${p.class_label}` })),
    items: list.map((c) => { const p = K.get(c.student_id); const hidden = !!c.confidential && !full; return { id: c.id, code: c.code, student: p?.name ?? "", class_label: p?.class_label ?? "", registration_no: p?.registration_no ?? "", referred_to: c.referred_to, why: hidden ? null : c.why ?? "", confidential: !!c.confidential, opened_on: c.opened_on, update: c.latest_update ?? "", status: c.status }; }),
  };
}
export async function refer(inst: string, me: string, role: string, input: unknown) {
  const i = z.object({ student_id: uid, referred_to: z.string().trim().min(2, "Say who it is referred to.").max(120), why: z.string().trim().min(2, "Say why.").max(200), confidential: z.boolean().default(false) }).strict().parse(input);
  // only the counsellor can keep a reason confidential: the nurse could not read it back
  if (i.confidential) onlyCounsellor(role);
  await need132();
  const s = await student(inst, i.student_id);
  return check(await supabaseAdmin.from("welfare_cases").insert({ institution_id: inst, student_id: s.id, referred_to: i.referred_to, owner: (await whoAmI(inst, me)).name, why: i.why, confidential: i.confidential }).select("id, code").single());
}
export async function updateReferral(inst: string, id: string, input: unknown) {
  const i = z.object({ update: z.string().trim().min(2, "Write what has happened.").max(200), close: z.boolean().default(false) }).strict().parse(input);
  await need132();
  const r = (check(await supabaseAdmin.from("welfare_cases").update({ latest_update: i.update, ...(i.close ? { status: "Closed" } : {}) }).eq("id", uid.parse(id)).eq("institution_id", inst).select("id")) ?? []) as unknown[];
  if (!r.length) throw new HttpError(404, "Referral not found.");
  return { ok: true };
}

// ═════════════ requests from parents ═════════════
export async function requests(inst: string, role: string) {
  const full = noteReader(role) === "all";
  const [list, people, who] = await Promise.all([parentRequests(inst, "Counselling"), enrolled(inst), counsellors(inst)]);
  const K = new Map(people.map((p) => [p.id, p]));
  return {
    counsellors: who.choices,
    // the topic, who and when; the parent's own note is the counsellor's to read
    items: list.map((r) => { const p = K.get(r.student_id ?? ""); return { id: r.id, code: r.code, child: p?.name ?? "", class_label: p?.class_label ?? "", parent: one(r.guardians)?.full_name ?? "", details: full || !who.own.length ? r.details : withoutNote(r.details), sent_on: r.raised_on, status: r.status }; }),
  };
}
export async function decideRequest(inst: string, id: string, input: unknown, from: Sender) {
  const i = z.discriminatedUnion("action", [
    z.object({ action: z.literal("book"), session_at: when, counsellor: z.string().trim().min(2).max(80) }).strict(),
    z.object({ action: z.literal("decline") }).strict(),
  ]).parse(input);
  const r = check(await supabaseAdmin.from("parent_requests").select("id, code, student_id, status, details").eq("institution_id", inst).eq("kind", "app").eq("req_type", "Counselling").eq("id", uid.parse(id)).maybeSingle()) as { id: string; code: string; student_id: string | null; status: string; details: string } | null;
  if (!r || !r.student_id) throw new HttpError(404, "Request not found.");
  if (r.status !== "Sent") throw new HttpError(409, "This request is already answered.");
  const s = await student(inst, r.student_id);
  const claim = (check(await supabaseAdmin.from("parent_requests").update({ status: i.action === "book" ? "Booked" : "Declined" }).eq("id", r.id).eq("institution_id", inst).eq("status", "Sent").select("id")) ?? []) as unknown[];
  if (!claim.length) throw new HttpError(409, "This request is already answered.");
  if (i.action === "book") {
    const topic = TOPICS.find((t) => r.details.startsWith(`${t} · `));
    try { await book(inst, { student_id: s.id, session_at: i.session_at, referred_by: "Parent", counsellor: i.counsellor, ...(topic && (await ready132()) ? { about: topic } : {}) }); }
    catch (err) { await supabaseAdmin.from("parent_requests").update({ status: "Sent" }).eq("id", r.id).eq("institution_id", inst); throw err; }
  }
  const at = i.action === "book" ? new Date(`${i.session_at}:00+05:30`).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Kolkata" }) : "";
  // the reply says when, never why
  await tellFamily(inst, s.id, SUBJECT.counselling, i.action === "book" ? `Your request ${r.code} is booked for ${at}.` : `Your request ${r.code} could not be booked. Please contact the school.`, from).catch((err) => console.error("Counselling reply failed:", err instanceof Error ? err.message : err));
  return { ok: true };
}
