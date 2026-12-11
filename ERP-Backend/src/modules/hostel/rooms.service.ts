import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import * as ho from "../school/hostel.service";
import { roster } from "../school/student-mgmt.service";
import { directory } from "../school/hr.service";
import { alertsFor } from "../health/health-rules";
import { APPLICATION, LEAVE_REQUEST, addDays, bedRefusal, need133, nice, parseApplication, sexOf, today } from "./hostel-rules";
import { dues } from "../school/fees.service";
import { schoolCache } from "../../lib/school-cache";
import { decide as decideLeave } from "./leave.service";
import { studentName, SUBJECT, tellHostel, type Sender } from "./hostel-notify";

/** Hostels, floor plan, rooms, beds and who sleeps where, on the School Admin hostel module's own records. */
const uid = z.string().uuid("Invalid id.");
const LETTERS = "ABCDEFGHIJKL";
export const letter = (seq: number) => LETTERS[seq - 1] ?? String(seq);
/** "B-101-A": the room and the bed's letter. */
export const bedName = (room: string, seq: number) => `${room}-${letter(seq)}`;

export const one = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? v[0] ?? null : v ?? null);
type Kid = Awaited<ReturnType<typeof roster>>["items"][number];
export const enrolledKid = (k: Kid) => k.status === "Enrolled" || k.enrol_status === "Enrolled";

/** The hostel records with the school's roster, and where each bed and resident is. */
// The hostel's records read as one picture. Everyone of the school who asks within a few seconds shares it, and it is dropped
// the moment a hostel record or a student changes, so it is read-only.
const worlds = schoolCache<Awaited<ReturnType<typeof build>>>(["hostel", "roster"], 15_000);
export async function world(inst: string): Promise<Awaited<ReturnType<typeof build>>> {
  await need133();
  return worlds.get(inst, () => build(inst));
}
async function build(inst: string) {
  const [s, ro] = await Promise.all([ho.load(inst), roster(inst)]);
  const kids = new Map(ro.items.map((k) => [k.id, k]));
  const hostels = new Map(s.hostels.map((h) => [h.id, h]));
  const rooms = new Map(s.rooms.map((r) => [r.id, r]));
  const beds = new Map(s.beds.map((b) => [b.id, b]));
  const byBed = new Map(s.allocs.map((a) => [a.bed_id, a]));
  const byStudent = new Map(s.allocs.map((a) => [a.student_id, a]));
  const place = (bedId: string | null | undefined) => {
    const b = bedId ? beds.get(bedId) : undefined; const r = b ? rooms.get(b.room_id) : undefined; const h = r ? hostels.get(r.hostel_id) : undefined;
    return { bed: b && r ? bedName(r.code, b.seq) : "", room: r?.code ?? "", hostel: h?.name ?? "", hostel_id: h?.id ?? "", type: r?.room_type ?? "" };
  };
  const bedOfStudent = (id: string) => place(byStudent.get(id)?.bed_id);
  return { s, ro, kids, hostels, rooms, beds, byBed, byStudent, place, bedOfStudent };
}
export type World = Awaited<ReturnType<typeof world>>;

/** Beds of a set of rooms: how many there are, blocked, taken, and free to give out. */
export function bedCounts(w: Pick<World, "s" | "byBed">, roomIds: Set<string>) {
  const blockedRooms = new Set(w.s.rooms.filter((r) => r.maintenance).map((r) => r.id));
  const mine = w.s.beds.filter((b) => roomIds.has(b.room_id));
  const occupied = mine.filter((b) => w.byBed.has(b.id)).length;
  const blocked = mine.filter((b) => blockedRooms.has(b.room_id) && !w.byBed.has(b.id)).length;
  const usable = mine.length - blocked;
  return { beds: mine.length, blocked, occupied, usable, free: usable - occupied, pct: usable ? Math.round((occupied / usable) * 100) : 0 };
}

// ═════════════ hostels ═════════════
export async function hostelCards(inst: string) {
  const w = await world(inst);
  const [dir, types, plans] = await Promise.all([directory(inst), ho.rooms(inst), ho.mealPlans(inst)]);
  const staff = new Map(dir.items.map((x) => [x.id, x]));
  const person = (id: string | null | undefined, name = "") => { const p = id ? staff.get(id) : undefined; return { name: p?.name ?? name, phone: p?.mobile ?? "" }; };
  return {
    items: w.s.hostels.filter((h) => h.status === "Active").map((h) => {
      const rooms = w.s.rooms.filter((r) => r.hostel_id === h.id);
      return {
        id: h.id, name: h.name, gender: h.gender ?? "", rooms: rooms.length, floors: new Set(rooms.map((r) => r.floor_id)).size, ...bedCounts(w, new Set(rooms.map((r) => r.id))),
        warden: person(h.warden_id, h.warden), night_warden: person(h.night_warden_id), facilities: h.facilities ?? "",
      };
    }),
    types: types.types.map((t) => ({ name: t.name, beds: t.beds ?? null, ac: !!t.ac, for_classes: t.for_classes, fee_per_year: t.fee_per_year, rooms: w.s.rooms.filter((r) => r.room_type === t.name).length })),
    mess: plans.items.filter((p) => p.status === "Active").map((p) => ({ name: p.name, per_month: p.per_month })),
  };
}

// ═════════════ floor plan ═════════════
export async function floorPlan(inst: string) {
  const w = await world(inst);
  return {
    hostels: w.s.hostels.filter((h) => h.status === "Active").map((h) => {
      const buildings = w.s.buildings.filter((b) => b.hostel_id === h.id);
      const floors = w.s.floors.filter((f) => buildings.some((b) => b.id === f.building_id)).map((f) => {
        const rooms = w.s.rooms.filter((r) => r.floor_id === f.id);
        const b = buildings.find((x) => x.id === f.building_id)!;
        return {
          id: f.id, sort: f.sort, building: buildings.length > 1 ? b.name : "", free: bedCounts(w, new Set(rooms.map((r) => r.id))).free,
          rooms: rooms.map((r) => ({
            id: r.id, code: r.code, type: r.room_type, blocked: r.maintenance,
            beds: w.s.beds.filter((x) => x.room_id === r.id).sort((a, c) => a.seq - c.seq).map((x) => {
              const a = w.byBed.get(x.id); const k = a ? w.kids.get(a.student_id) : undefined;
              return { id: x.id, label: bedName(r.code, x.seq), state: a ? "Occupied" : r.maintenance ? "Blocked" : "Vacant", student_id: a?.student_id ?? "", student: k?.name ?? "", class_label: k?.class_label ?? "" };
            }),
          })),
        };
      }).filter((f) => f.rooms.length).sort((a, c) => c.sort - a.sort || a.building.localeCompare(c.building));
      return { id: h.id, name: h.name, gender: h.gender ?? "", floors };
    }),
  };
}

// ═════════════ rooms and beds ═════════════
export async function roomList(inst: string) {
  const plan = await floorPlan(inst); const w = await world(inst);
  return {
    items: plan.hostels.flatMap((h) => h.floors.flatMap((f) => f.rooms.map((r) => {
      const used = r.beds.filter((b) => b.state === "Occupied").length;
      return {
        id: r.id, code: r.code, hostel_id: h.id, hostel: h.name, floor: f.sort, type: r.type, used, total: r.beds.length,
        residents: r.beds.filter((b) => b.student).map((b) => b.student.split(" ")[0]).join(", "),
        status: ho.roomStatus(w.s, w.rooms.get(r.id)!), blocked: r.blocked, beds: r.beds,
      };
    }))).sort((a, b) => a.hostel.localeCompare(b.hostel) || a.code.localeCompare(b.code)),
  };
}
export async function bedList(inst: string) {
  const w = await world(inst);
  const extra = check(await supabaseAdmin.from("hostel_beds").select("id, cot_no, locker_no").eq("institution_id", inst).limit(10000)) as { id: string; cot_no: string; locker_no: string }[];
  const tags = new Map(extra.map((x) => [x.id, x]));
  const items = w.s.beds.map((b) => {
    const r = w.rooms.get(b.room_id)!; const a = w.byBed.get(b.id); const k = a ? w.kids.get(a.student_id) : undefined;
    return {
      id: b.id, label: bedName(r.code, b.seq), hostel_id: r.hostel_id, hostel: w.hostels.get(r.hostel_id)?.name ?? "", type: r.room_type, cot: tags.get(b.id)?.cot_no ?? "", locker: tags.get(b.id)?.locker_no ?? "",
      student_id: a?.student_id ?? "", student: k?.name ?? "", class_name: k?.class_name ?? "", status: a ? "Occupied" : r.maintenance ? "Blocked" : "Vacant",
    };
  }).sort((a, b) => a.hostel.localeCompare(b.hostel) || a.label.localeCompare(b.label));
  const count = (s: string) => items.filter((i) => i.status === s).length;
  return { counts: { beds: items.length, occupied: count("Occupied"), vacant: count("Vacant"), blocked: count("Blocked") }, items };
}
export const setBlocked = (inst: string, roomId: string, input: unknown) => ho.setMaintenance(inst, roomId, input);

/** The next room numbers on a floor: after B-301 … B-308 come B-309, B-310; a new floor starts at 01. */
export function nextRoomCodes(existing: string[], prefix: string, floor: number, count: number) {
  const head = `${prefix}-${floor}`;
  const last = Math.max(0, ...existing.filter((c) => c.startsWith(head) && /^\d{2}$/.test(c.slice(head.length))).map((c) => Number(c.slice(head.length))));
  if (last + count > 99) throw new HttpError(400, "A floor holds at most 99 rooms.");
  return Array.from({ length: count }, (_, k) => `${head}${String(last + k + 1).padStart(2, "0")}`);
}
const FLOORS = ["First", "Second", "Third", "Fourth", "Fifth", "Sixth", "Seventh", "Eighth", "Ninth", "Tenth"];
export async function addRooms(inst: string, input: unknown) {
  const i = z.object({ hostel_id: uid, floor: z.number().int().min(1, "Enter the floor.").max(FLOORS.length), room_type: z.string().trim().min(1, "Choose the room type.").max(30), count: z.number().int().min(1, "Enter how many rooms.").max(30) }).strict().parse(input);
  const w = await world(inst);
  if (!w.hostels.has(i.hostel_id)) throw new HttpError(404, "Hostel not found.");
  const type = check(await supabaseAdmin.from("hostel_room_types").select("name, beds").eq("institution_id", inst).eq("name", i.room_type).maybeSingle()) as { name: string; beds: number | null } | null;
  if (!type) throw new HttpError(404, "Room type not found.");
  if (!type.beds) throw new HttpError(409, "The number of beds of this room type is not known. Ask the School Admin.");
  const buildings = w.s.buildings.filter((b) => b.hostel_id === i.hostel_id);
  const onFloor = w.s.floors.find((f) => f.sort === i.floor && buildings.some((b) => b.id === f.building_id) && w.s.rooms.some((r) => r.floor_id === f.id));
  const building = buildings.find((b) => b.id === onFloor?.building_id) ?? buildings[0];
  if (!building) throw new HttpError(409, "This hostel has no building yet. Ask the School Admin.");
  const mine = w.s.rooms.filter((r) => r.hostel_id === i.hostel_id);
  const prefix = mine.find((r) => r.building_id === building.id)?.code.split("-")[0] ?? (w.hostels.get(i.hostel_id)!.name.match(/[A-Za-z]/)?.[0] ?? "H").toUpperCase();
  const codes = nextRoomCodes(mine.map((r) => r.code), prefix, i.floor, i.count);
  let floor = w.s.floors.find((f) => f.building_id === building.id && f.sort === i.floor);
  floor ??= check(await supabaseAdmin.from("hostel_floors").insert({ institution_id: inst, building_id: building.id, name: FLOORS[i.floor - 1], sort: i.floor }).select("id, building_id, name, sort").single()) as NonNullable<typeof floor>;
  // two people adding at once meet the one-code-per-hostel rule, and the second is asked to try again
  const made = check(await supabaseAdmin.from("hostel_rooms").insert(codes.map((code) => ({ institution_id: inst, hostel_id: i.hostel_id, building_id: building.id, floor_id: floor.id, code, room_type: type.name, beds: type.beds }))).select("id, code")) as { id: string; code: string }[];
  const beds = made.flatMap((r) => Array.from({ length: type.beds! }, (_, k) => ({ institution_id: inst, room_id: r.id, ...ho.bedRow(r.code, k + 1, true) })));
  const put = await supabaseAdmin.from("hostel_beds").insert(beds).select("id");
  if (put.error) { await supabaseAdmin.from("hostel_rooms").delete().eq("institution_id", inst).in("id", made.map((r) => r.id)); check(put); }
  return { codes };
}

// ═════════════ giving out beds ═════════════
/** Who can be given a bed, and the beds that are free, each with its hostel's rule so only a fitting one is offered. */
export async function options(inst: string) {
  const w = await world(inst);
  const [plans, types] = await Promise.all([ho.mealPlans(inst), ho.rooms(inst)]);
  const forClasses = new Map(types.types.map((t) => [t.name, t.for_classes]));
  return {
    students: w.ro.items.filter((k) => enrolledKid(k) && !w.byStudent.has(k.id)).slice(0, 5000).map((k) => ({ id: k.id, name: k.name, class_label: k.class_label, registration_no: k.registration_no, gender: k.gender })),
    beds: w.s.beds.filter((b) => !w.byBed.has(b.id) && !w.rooms.get(b.room_id)?.maintenance).map((b) => {
      const r = w.rooms.get(b.room_id)!; const h = w.hostels.get(r.hostel_id)!;
      return { id: b.id, label: bedName(r.code, b.seq), hostel_id: h.id, hostel: h.name, hostel_gender: h.gender ?? "", type: r.room_type, for_classes: forClasses.get(r.room_type) ?? "" };
    }).sort((a, b) => a.hostel.localeCompare(b.hostel) || a.label.localeCompare(b.label)),
    plans: plans.items.filter((p) => p.status === "Active").map((p) => ({ id: p.id, name: p.name, per_month: p.per_month })),
  };
}

export interface Parent { id: string; name: string; relation: string; mobile: string }
/** Each student's parents in this school, the father or mother first. */
export async function parentsOfStudents(inst: string, studentIds: string[]) {
  const out = new Map<string, Parent[]>();
  for (let at = 0; at < studentIds.length; at += 300) {
    const rows = (check(await supabaseAdmin.from("student_guardians").select("student_id, relation, guardians:guardian_id!inner(id, institution_id, full_name, phone)").eq("guardians.institution_id", inst).in("student_id", studentIds.slice(at, at + 300))) ?? []) as unknown as { student_id: string; relation: string; guardians: { id: string; full_name: string; phone: string } | { id: string; full_name: string; phone: string }[] | null }[];
    for (const r of rows) { const g = one(r.guardians); if (g) out.set(r.student_id, [...(out.get(r.student_id) ?? []), { id: g.id, name: g.full_name, relation: r.relation, mobile: g.phone === "-" ? "" : g.phone }]); }
  }
  const rank = (r: string) => (r === "Father" ? 0 : r === "Mother" ? 1 : 2);
  for (const list of out.values()) list.sort((a, b) => rank(a.relation) - rank(b.relation));
  return out;
}
/** Only the food allergy of a health alert: what the mess must know, and nothing else from the record. */
export const allergyOf = (alert: string) => alert.split(" · ").find((p) => /^(severe )?allergy:/i.test(p))?.replace(/^(severe )?allergy:\s*/i, "Allergy: ") ?? "";
export async function foodAlerts(inst: string, ids: string[], mods: string[]) {
  const out = new Map<string, { allergy: string; what_to_do: string; severe: boolean }>();
  if (!mods.includes("health_welfare")) return out;
  for (let at = 0; at < ids.length; at += 300) {
    for (const [id, a] of await alertsFor(inst, ids.slice(at, at + 300))) { const allergy = allergyOf(a.alert); if (allergy) out.set(id, { allergy, what_to_do: a.what_to_do, severe: a.severe }); }
  }
  return out;
}
/** What the mess is told about a resident: the food allergy on the health record and the diet noted by the hostel. */
export const dietText = (allergy: string | undefined, note: string | undefined) => [allergy, note].filter(Boolean).join(" · ");

const DIET: Record<string, string> = { Vegetarian: "Veg", "Non-vegetarian": "Non-veg", Jain: "Jain" };
const PREFERS: Record<string, string> = { "Twin room": "2-bed", "Four-bed room": "4-bed", Dormitory: "Dormitory" };

// ═════════════ applications waiting for a bed ═════════════
interface Application { id: string; code: string; student_id: string; prefers: string; diet: string; diet_note: string; home_town: string; guardian_id: string | null; applied_on: string; status: string }
export async function applications(inst: string, w?: World, mods: string[] = []) {
  const x = w ?? (await world(inst));
  const rows = ((check(await supabaseAdmin.from("hostel_applications").select("id, code, student_id, prefers, diet, diet_note, home_town, guardian_id, applied_on, status").eq("institution_id", inst).eq("status", "Pending").order("applied_on").order("code").limit(1000)) ?? []) as Application[]).filter((r) => x.kids.has(r.student_id) && !x.byStudent.has(r.student_id));
  const ids = rows.map((r) => r.student_id);
  const [parents, food] = await Promise.all([parentsOfStudents(inst, ids), foodAlerts(inst, ids, mods)]);
  return {
    items: rows.map((r) => {
      const k = x.kids.get(r.student_id)!; const list = parents.get(r.student_id) ?? []; const p = list.find((g) => g.id === r.guardian_id) ?? list[0];
      return { id: r.id, code: r.code, student_id: k.id, student: k.name, class_label: k.class_label, gender: k.gender, home_town: r.home_town, prefers: r.prefers, diet: r.diet, diet_note: dietText(food.get(k.id)?.allergy, r.diet_note), note: r.diet_note, parent: p?.name ?? "", mobile: p?.mobile ?? "", applied_on: r.applied_on, status: r.status };
    }),
  };
}
export async function rejectApplication(inst: string, me: string, id: string, input: unknown, from: Sender) {
  const { reason } = z.object({ reason: z.string().trim().min(3, "Tell the parent why.").max(200) }).strict().parse(input); await need133();
  const r = check(await supabaseAdmin.from("hostel_applications").update({ status: "Rejected", reply: reason, decided_by: me }).eq("id", uid.parse(id)).eq("institution_id", inst).eq("status", "Pending").select("student_id, code")) as { student_id: string; code: string }[];
  if (!r.length) throw new HttpError(409, "That application is already decided.");
  await tellHostel(inst, r[0]!.student_id, SUBJECT.application, `Hostel application ${r[0]!.code} was not approved: ${reason}`, from);
  return { ok: true };
}

export const allocationIn = z.object({
  student_id: uid, bed_id: uid, meal_plan_id: uid.nullable().optional(), diet_note: z.string().trim().max(80).optional(), home_town: z.string().trim().max(60).optional(), out_of_state: z.boolean().optional(),
}).strict();
export async function allocateBed(inst: string, me: string, input: unknown, from: Sender) {
  const i = allocationIn.parse(input);
  await need133();
  if (i.meal_plan_id && !check(await supabaseAdmin.from("hostel_meal_plans").select("id").eq("id", i.meal_plan_id).eq("institution_id", inst).maybeSingle())) throw new HttpError(404, "Meal plan not found.");
  // one bed one resident, blocked rooms and the boys / girls rule are checked here and held by the database
  const made = (await ho.allocate(inst, { student_id: i.student_id, bed_id: i.bed_id })) as { id: string };
  check(await supabaseAdmin.from("hostel_allocations").update({ meal_plan_id: i.meal_plan_id ?? null, diet_note: i.diet_note ?? "", home_town: i.home_town ?? "", out_of_state: i.out_of_state ?? false }).eq("id", made.id).eq("institution_id", inst).select("id"));
  check(await supabaseAdmin.from("hostel_applications").update({ status: "Allocated", decided_by: me }).eq("institution_id", inst).eq("student_id", i.student_id).eq("status", "Pending").select("id"));
  const w = await world(inst); const at = w.bedOfStudent(i.student_id);
  await tellHostel(inst, i.student_id, SUBJECT.allocated, `${await studentName(inst, i.student_id)} has bed ${at.bed} in ${at.hostel} from ${nice(today())}.`, from, { text: true });
  return { id: made.id, bed: at.bed };
}

// ═════════════ requests from the parent app: applications and outings ═════════════
interface Request { id: string; code: string; req_type: string; details: string; student_id: string | null; guardian_id: string | null; raised_on: string; status: string; g: { full_name: string } | { full_name: string }[] | null }
/** The words of a parent's application: "Weekly boarding from Term 3 · twin room · vegetarian". */
export function applicationWords(details: string) {
  const a = parseApplication(details);
  return [[a.boarding, a.from && `from ${a.from}`].filter(Boolean).join(" "), a.room.toLowerCase(), a.food.toLowerCase(), a.home_town && `home: ${a.home_town}`, a.note].filter(Boolean).join(" · ");
}
/** Requests the hostel still has to answer: not decided, or marked approved elsewhere with nothing done yet. */
export async function parentRequests(inst: string, w?: World) {
  const x = w ?? (await world(inst));
  const [rows, apps, outs] = await Promise.all([
    supabaseAdmin.from("parent_requests").select("id, code, req_type, details, student_id, guardian_id, raised_on, status, g:guardian_id(full_name)").eq("institution_id", inst).eq("kind", "app").in("req_type", [APPLICATION, LEAVE_REQUEST]).in("status", ["Sent", "Approved"]).gte("raised_on", addDays(today(), -90)).order("raised_on").limit(1000),
    supabaseAdmin.from("hostel_applications").select("request_id").eq("institution_id", inst).not("request_id", "is", null).limit(5000),
    supabaseAdmin.from("hostel_attendance").select("request_id").eq("institution_id", inst).not("request_id", "is", null).limit(5000),
  ]);
  const used = new Set([...((check(apps) ?? []) as { request_id: string }[]), ...((check(outs) ?? []) as { request_id: string }[])].map((r) => r.request_id));
  return {
    items: ((check(rows) ?? []) as unknown as Request[]).flatMap((r) => {
      const k = r.student_id ? x.kids.get(r.student_id) : undefined;
      if (!k || used.has(r.id)) return [];
      const application = r.req_type === APPLICATION;
      // an application is for someone without a bed; an outing is for someone with one
      if (application === x.byStudent.has(k.id)) return [];
      return [{ id: r.id, code: r.code, type: r.req_type, student_id: k.id, student: k.name, class_label: k.class_label, parent: one(r.g)?.full_name ?? "", details: application ? applicationWords(r.details) : r.details, sent_on: r.raised_on, status: r.status }];
    }),
  };
}
export async function decideParentRequest(inst: string, me: string, id: string, input: unknown, from: Sender) {
  const i = z.object({ action: z.enum(["approve", "decline"]), reason: z.string().trim().max(200).optional() }).strict().parse(input); await need133();
  const r = check(await supabaseAdmin.from("parent_requests").select("id, code, req_type, details, student_id, guardian_id, status").eq("id", uid.parse(id)).eq("institution_id", inst).eq("kind", "app").in("req_type", [APPLICATION, LEAVE_REQUEST]).maybeSingle()) as { id: string; code: string; req_type: string; details: string; student_id: string | null; guardian_id: string | null; status: string } | null;
  if (!r || !r.student_id) throw new HttpError(404, "Request not found.");
  if (r.req_type === LEAVE_REQUEST) return decideLeave(inst, me, r.id, i, from);
  if (!["Sent", "Approved"].includes(r.status)) throw new HttpError(409, "That request is already decided.");
  if ((check(await supabaseAdmin.from("hostel_applications").select("id").eq("institution_id", inst).eq("request_id", r.id).limit(1)) as unknown[]).length) throw new HttpError(409, "That request is already approved.");
  const name = await studentName(inst, r.student_id);
  if (i.action === "decline") {
    if (!i.reason || i.reason.length < 3) throw new HttpError(400, "Tell the parent why.");
    check(await supabaseAdmin.from("parent_requests").update({ status: "Declined" }).eq("id", r.id).eq("institution_id", inst).select("id"));
    await tellHostel(inst, r.student_id, SUBJECT.application, `Request ${r.code} for ${name} was not approved: ${i.reason}`, from);
    return { ok: true };
  }
  const w = await world(inst);
  if (w.byStudent.has(r.student_id)) throw new HttpError(409, "That student already has a bed.");
  const a = parseApplication(r.details);
  const made = await supabaseAdmin.from("hostel_applications").insert({ institution_id: inst, student_id: r.student_id, guardian_id: r.guardian_id, request_id: r.id, prefers: (PREFERS[a.room] ?? a.room).slice(0, 40), diet: DIET[a.food] ?? "", diet_note: a.note.slice(0, 80), home_town: a.home_town.slice(0, 60), decided_by: me }).select("code").single();
  if (made.error?.code === "23505") throw new HttpError(409, "An application for this student is already waiting for a bed.");
  const app = check(made) as { code: string };
  check(await supabaseAdmin.from("parent_requests").update({ status: "Approved" }).eq("id", r.id).eq("institution_id", inst).select("id"));
  await tellHostel(inst, r.student_id, SUBJECT.application, `Hostel application ${app.code} for ${name} is approved. The hostel will allot a bed.`, from);
  return { ok: true, application: app.code };
}

// ═════════════ residents ═════════════
export async function residents(inst: string, mods: string[]) {
  const w = await world(inst);
  const ids = w.s.allocs.map((a) => a.student_id);
  const [plans, parents, food, extra, out] = await Promise.all([
    ho.mealPlans(inst), parentsOfStudents(inst, ids), foodAlerts(inst, ids, mods),
    supabaseAdmin.from("hostel_allocations").select("id, diet_note, home_town, out_of_state, next_meal_plan_id, next_plan_from").eq("institution_id", inst).neq("status", "Vacated").limit(10000),
    supabaseAdmin.from("hostel_attendance").select("student_id").eq("institution_id", inst).eq("status", "Out").limit(5000),
  ]);
  const P = new Map(plans.items.map((p) => [p.id, p.name]));
  const E = new Map((check(extra) as { id: string; diet_note: string; home_town: string; out_of_state: boolean; next_meal_plan_id: string | null; next_plan_from: string | null }[]).map((e) => [e.id, e]));
  const gone = new Set((check(out) as { student_id: string }[]).map((o) => o.student_id));
  const items = w.s.allocs.map((a) => {
    const k = w.kids.get(a.student_id); const e = E.get(a.id); const p = parents.get(a.student_id)?.[0];
    return {
      id: a.id, student_id: a.student_id, student: k?.name ?? "", class_label: k?.class_label ?? "", registration_no: k?.registration_no ?? "", gender: k?.gender ?? "", ...w.place(a.bed_id), from: a.from_date, status: a.status,
      meal_plan_id: a.meal_plan_id, meal_plan: a.meal_plan_id ? P.get(a.meal_plan_id) ?? "" : "", next_plan: e?.next_meal_plan_id ? `${P.get(e.next_meal_plan_id) ?? ""} from ${nice(e.next_plan_from!)}` : "",
      diet: dietText(food.get(a.student_id)?.allergy, e?.diet_note), home_town: e?.home_town ?? "", out_of_state: !!e?.out_of_state, parent: p?.name ?? "", mobile: p?.mobile ?? "",
      now: a.status === "On home leave" || gone.has(a.student_id) ? "On leave" : "Present",
    };
  }).sort((a, b) => a.hostel.localeCompare(b.hostel) || a.bed.localeCompare(b.bed));
  const boys = items.filter((r) => sexOf(r.gender) === "Boys").length; const girls = items.filter((r) => sexOf(r.gender) === "Girls").length;
  return { counts: { residents: items.length, boys, girls, on_leave: items.filter((r) => r.now === "On leave").length, special: items.filter((r) => r.diet).length, out_of_state: items.filter((r) => r.out_of_state).length }, items };
}

/** One resident: the bed, parents, the health alert with what to do (never the health record), leave and complaints. */
export async function resident(inst: string, studentId: string, mods: string[]) {
  const w = await world(inst);
  const a = w.byStudent.get(uid.parse(studentId)); const k = w.kids.get(studentId);
  if (!a || !k) throw new HttpError(404, "That student is not in the hostel.");
  const [plans, parents, alerts, own, outs, comps] = await Promise.all([
    ho.mealPlans(inst), parentsOfStudents(inst, [studentId]),
    mods.includes("health_welfare") ? alertsFor(inst, [studentId]) : Promise.resolve(new Map<string, never>()),
    supabaseAdmin.from("hostel_allocations").select("diet_note, home_town, out_of_state").eq("id", a.id).eq("institution_id", inst).maybeSingle(),
    supabaseAdmin.from("hostel_attendance").select("id, att_date, kind, out_time, in_time, back_on, back_by, status, collector, consent_by, gate_pass_id").eq("institution_id", inst).eq("student_id", studentId).neq("kind", "Night roll call").order("att_date", { ascending: false }).limit(6),
    supabaseAdmin.from("hostel_complaints").select("id, code, issue, status").eq("institution_id", inst).eq("student_id", studentId).order("raised_on", { ascending: false }).limit(5),
  ]);
  const h = alerts.get(studentId) as { alert: string; what_to_do: string; severe: boolean } | undefined;
  const e = check(own) as { diet_note: string; home_town: string; out_of_state: boolean } | null;
  return {
    date: today(), student_id: k.id, allocation_id: a.id, name: k.name, class_label: k.class_label, registration_no: k.registration_no, ...w.place(a.bed_id), from: a.from_date, status: a.status,
    meal_plan: plans.items.find((p) => p.id === a.meal_plan_id)?.name ?? "", diet_note: e?.diet_note ?? "", home_town: e?.home_town ?? "", out_of_state: !!e?.out_of_state,
    parents: parents.get(studentId) ?? [],
    alert: h ? { alert: h.alert, what_to_do: h.what_to_do, severe: h.severe } : null,
    outings: (check(outs) ?? []) as { id: string; att_date: string; kind: string; out_time: string | null; in_time: string | null; back_on: string | null; back_by: string; status: string; collector: string; consent_by: string; gate_pass_id: string | null }[],
    complaints: (check(comps) ?? []) as { id: string; code: string; issue: string; status: string }[],
  };
}
/** The hostel's own notes on a resident. */
export async function saveResident(inst: string, id: string, input: unknown) {
  const i = z.object({ diet_note: z.string().trim().max(80), home_town: z.string().trim().max(60), out_of_state: z.boolean() }).strict().parse(input); await need133();
  const r = check(await supabaseAdmin.from("hostel_allocations").update(i).eq("id", uid.parse(id)).eq("institution_id", inst).neq("status", "Vacated").select("id")) as unknown[];
  if (!r.length) throw new HttpError(404, "Not found.");
  return { ok: true };
}

// ═════════════ room changes ═════════════
/** Moves a resident to a free bed of a hostel for their gender, and tells the parents. */
async function moveTo(inst: string, w: World, allocationId: string, bedId: string, from: Sender) {
  const a = w.s.allocs.find((x) => x.id === allocationId); if (!a) throw new HttpError(404, "Not found.");
  if (a.status === "On home leave") throw new HttpError(409, "The student is away. Move them when they are back.");
  if (a.status === "Transfer requested") await ho.allocationAction(inst, a.id, { action: "cancel_transfer" });
  await ho.allocationAction(inst, a.id, { action: "request_transfer", bed_id: bedId });
  try { await ho.allocationAction(inst, a.id, { action: "approve_transfer" }); }
  catch (err) { await ho.allocationAction(inst, a.id, { action: "cancel_transfer" }).catch(() => undefined); throw err; }
  const to = (await world(inst)).bedOfStudent(a.student_id);
  await tellHostel(inst, a.student_id, SUBJECT.moved, `${await studentName(inst, a.student_id)} has moved to bed ${to.bed} in ${to.hostel}.`, from);
  return to.bed;
}
export async function changeRoom(inst: string, me: string, allocationId: string, input: unknown, from: Sender) {
  const { bed_id } = z.object({ bed_id: uid }).strict().parse(input);
  const w = await world(inst); const a = w.s.allocs.find((x) => x.id === uid.parse(allocationId)); if (!a) throw new HttpError(404, "Not found.");
  const bed = await moveTo(inst, w, a.id, bed_id, from);
  check(await supabaseAdmin.from("hostel_room_changes").update({ status: "Moved", decided_by: me }).eq("institution_id", inst).eq("student_id", a.student_id).eq("status", "Pending").select("id"));
  return { bed };
}
interface Change { id: string; code: string; student_id: string; reason: string; asked_on: string; status: string }
/** Requests waiting: from the parent app, and transfers the School Admin asked for. */
export async function roomChanges(inst: string, w?: World) {
  const x = w ?? (await world(inst));
  const rows = ((check(await supabaseAdmin.from("hostel_room_changes").select("id, code, student_id, reason, asked_on, status").eq("institution_id", inst).eq("status", "Pending").order("asked_on").limit(1000)) ?? []) as Change[]).filter((r) => x.byStudent.has(r.student_id));
  const named = (student_id: string) => { const k = x.kids.get(student_id); return { student: k?.name ?? "", class_label: k?.class_label ?? "", registration_no: k?.registration_no ?? "", now_in: x.bedOfStudent(student_id).bed }; };
  return {
    items: [
      ...rows.map((r) => ({ id: r.id, code: r.code, student_id: r.student_id, ...named(r.student_id), reason: r.reason, asked_on: r.asked_on as string | null, status: "Pending", to_bed_id: "" })),
      ...x.s.allocs.filter((a) => a.status === "Transfer requested" && !rows.some((r) => r.student_id === a.student_id)).map((a) => ({ id: a.id, code: "School Admin", student_id: a.student_id, ...named(a.student_id), reason: `Transfer to ${x.place(a.transfer_bed_id).bed}`, asked_on: null, status: "Pending", to_bed_id: a.transfer_bed_id ?? "" })),
    ],
  };
}
export async function decideChange(inst: string, me: string, id: string, input: unknown, from: Sender) {
  const i = z.object({ action: z.enum(["move", "reject"]), bed_id: uid.optional(), reason: z.string().trim().max(200).optional() }).strict().parse(input);
  const w = await world(inst);
  const item = (await roomChanges(inst, w)).items.find((r) => r.id === uid.parse(id));
  if (!item) throw new HttpError(409, "That request is already decided.");
  const a = w.byStudent.get(item.student_id)!;
  if (i.action === "move") {
    const bed = i.bed_id || item.to_bed_id; if (!bed) throw new HttpError(400, "Choose the new bed.");
    await moveTo(inst, w, a.id, bed, from);
    if (!item.to_bed_id) check(await supabaseAdmin.from("hostel_room_changes").update({ status: "Moved", decided_by: me }).eq("id", item.id).eq("institution_id", inst).select("id"));
    return { ok: true };
  }
  if (item.to_bed_id) { await ho.allocationAction(inst, a.id, { action: "cancel_transfer" }); return { ok: true }; }
  if (!i.reason || i.reason.length < 3) throw new HttpError(400, "Tell the parent why.");
  const done = check(await supabaseAdmin.from("hostel_room_changes").update({ status: "Rejected", reply: i.reason, decided_by: me }).eq("id", item.id).eq("institution_id", inst).eq("status", "Pending").select("id")) as unknown[];
  if (!done.length) throw new HttpError(409, "That request is already decided.");
  await tellHostel(inst, item.student_id, SUBJECT.moved, `Room change request ${item.code} was not approved: ${i.reason}`, from);
  return { ok: true };
}

// ═════════════ vacating ═════════════
export const LEAVE_REASONS = ["Becoming a day scholar", "Leaving the school", "End of the year", "Parent's request", "Disciplinary", "Other"] as const;
export const vacateIn = z.object({
  student_id: uid, left_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose the date."), reason: z.enum(LEAVE_REASONS), other: z.string().trim().max(50).optional(),
  inspected: z.literal(true, { message: "Inspect the room first." }), keys: z.literal(true, { message: "Collect the keys and locker first." }), dues: z.literal(true, { message: "Clear the hostel and mess dues first." }),
}).strict().refine((v) => v.reason !== "Other" || (v.other ?? "").length >= 2, { message: "Say what the reason is.", path: ["other"] });
/** The hostel and mess lines of a student's dues that are still unpaid. */
export const hostelDues = (lines: { key: string; due: number }[]) => lines.filter((l) => /:(hostel|mess)$/.test(l.key)).reduce((n, l) => n + l.due, 0);
export async function vacate(inst: string, input: unknown, from: Sender) {
  const i = vacateIn.parse(input);
  const w = await world(inst);
  const a = w.byStudent.get(i.student_id); if (!a) throw new HttpError(404, "That student is not in the hostel.");
  if (i.left_on > today()) throw new HttpError(400, "Vacate the bed on the day the student leaves, or after.");
  if (i.left_on < a.from_date) throw new HttpError(400, "That is before the student moved in.");
  if ((check(await supabaseAdmin.from("hostel_attendance").select("id").eq("institution_id", inst).eq("student_id", i.student_id).eq("status", "Out").limit(1)) as unknown[]).length) throw new HttpError(409, "The student is still out. Mark them returned first.");
  // the tick is checked against Fee & Finance: unpaid hostel or mess dues stop the bed being vacated
  if (from.mods.includes("fees")) {
    const owed = hostelDues((await dues(inst, i.student_id)).lines);
    if (owed > 0) throw new HttpError(409, `Fee & Finance still shows ₹${owed.toLocaleString("en-IN")} of hostel and mess dues for this student.`);
  }
  const bed = w.place(a.bed_id).bed;
  await ho.allocationAction(inst, a.id, { action: "vacate" });
  check(await supabaseAdmin.from("hostel_allocations").update({ left_on: i.left_on, leave_reason: i.reason === "Other" ? `Other: ${i.other}` : i.reason }).eq("id", a.id).eq("institution_id", inst).select("id"));
  // an outing approved but not yet taken, and a waiting room change, end with the bed
  const open = check(await supabaseAdmin.from("hostel_attendance").update({ status: "Cancelled" }).eq("institution_id", inst).eq("student_id", i.student_id).eq("status", "Approved").select("gate_pass_id")) as { gate_pass_id: string | null }[];
  const passes = open.flatMap((x) => (x.gate_pass_id ? [x.gate_pass_id] : []));
  if (passes.length) check(await supabaseAdmin.from("gate_passes").update({ status: "Cancelled" }).eq("institution_id", inst).in("id", passes).eq("status", "Expected").select("id"));
  check(await supabaseAdmin.from("hostel_room_changes").update({ status: "Rejected", reply: "The bed was vacated" }).eq("institution_id", inst).eq("student_id", i.student_id).eq("status", "Pending").select("id"));
  await tellHostel(inst, i.student_id, SUBJECT.vacated, `${await studentName(inst, i.student_id)}'s hostel bed ${bed} is vacated from ${nice(i.left_on)}.`, from);
  return { bed };
}
