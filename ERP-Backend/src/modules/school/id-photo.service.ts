import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { checkUploadLimits, privateLink } from "../../lib/private-files";
import { idSettings, roster } from "./student-mgmt.service";

/**
 * Student ID photos and the data a printed card needs, shared by School Admin and the class teacher. The photo is
 * private: one file per student under the school's own folder, read through a link that expires. A "Photos" row in
 * stu_documents named PHOTO_FILE records that the file is there.
 */
export const PHOTO_BUCKET = "student-photos";
export const PHOTO_FILE = "ID photo.jpg";
export const MAX_ID_PHOTO = 1024 * 1024;
export const MAX_PRINT = 100;
const photoPath = (inst: string, studentId: string) => `${inst}/${studentId}.jpg`;
const one = <T>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? (v[0] ?? null) : (v ?? null));

export async function saveIdPhoto(inst: string, studentId: string, data: Buffer, status: "Pending review" | "Verified") {
  if (!data.length) throw new HttpError(400, "Choose a photo first.");
  if (data.length > MAX_ID_PHOTO) throw new HttpError(413, "The photo is larger than 1 MB.");
  // judged from the file's own first bytes; the editor always sends a JPEG
  if (!(data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff)) throw new HttpError(415, "Upload a JPG photo.");
  await checkUploadLimits("jpg", data.length);
  if (!(await roster(inst)).items.some((r) => r.id === studentId)) throw new HttpError(404, "Student not found.");
  const made = await supabaseAdmin.storage.createBucket(PHOTO_BUCKET, { public: false, fileSizeLimit: MAX_ID_PHOTO });
  if (made.error && !/already exists|duplicate/i.test(made.error.message)) throw new HttpError(503, "Photo storage is not available right now.");
  if ((await supabaseAdmin.storage.from(PHOTO_BUCKET).upload(photoPath(inst, studentId), data, { contentType: "image/jpeg", upsert: true })).error) throw new HttpError(502, "Could not store the photo. Please try again.");
  check(await supabaseAdmin.from("stu_documents").delete().eq("institution_id", inst).eq("student_id", studentId).eq("doc_type", "Photos").eq("file_name", PHOTO_FILE).select("id"));
  check(await supabaseAdmin.from("stu_documents").insert({ institution_id: inst, student_id: studentId, doc_type: "Photos", file_name: PHOTO_FILE, status }).select("id"));
  return { ok: true };
}

/** Which students have an uploaded photo. */
export async function withPhoto(inst: string): Promise<Set<string>> {
  const rows = check(await supabaseAdmin.from("stu_documents").select("student_id").eq("institution_id", inst).eq("doc_type", "Photos").eq("file_name", PHOTO_FILE).limit(10000)) as { student_id: string }[];
  return new Set(rows.map((r) => r.student_id));
}

/** Each student's bus route, from the transport allocations of this school. */
export async function busRoutes(inst: string, ids: string[]): Promise<Map<string, string>> {
  const rows = (check(await supabaseAdmin.from("tr_allocations").select("student_id, tr_routes:route_id(name)").eq("institution_id", inst).in("student_id", ids)) ?? []) as unknown as { student_id: string; tr_routes: { name: string } | { name: string }[] | null }[];
  return new Map(rows.map((r) => [r.student_id, one(r.tr_routes)?.name ?? ""]));
}

/** The text in a student's QR code: the one issued for attendance, or the same form built from the admission number. */
export const qrText = (issued: string | undefined, registrationNo: string) => issued || registrationNo.replace(/[^A-Za-z0-9]+/g, "-").toUpperCase();

/** What to draw on the cards of some students of this school. Ids that are not on this year's roll are left out. */
export async function printData(inst: string, ids: string[]) {
  if (ids.length > MAX_PRINT) throw new HttpError(400, `Print up to ${MAX_PRINT} cards at a time.`);
  const [ro, settings, photos] = await Promise.all([roster(inst), idSettings(inst), withPhoto(inst)]);
  const wanted = new Set(ids);
  const students = ro.items.filter((r) => wanted.has(r.id));
  if (!students.length) return { settings, cards: [] };
  const list = students.map((s) => s.id);
  const [profiles, guardians, buses, issued] = await Promise.all([
    supabaseAdmin.from("student_profiles").select("student_id, blood_group, permanent_address, current_address").in("student_id", list),
    supabaseAdmin.from("student_guardians").select("student_id, relation, guardians:guardian_id(phone)").in("student_id", list),
    busRoutes(inst, list),
    supabaseAdmin.from("student_cards").select("student_id, qr_code").eq("institution_id", inst).in("student_id", list),
  ]);
  const codes = new Map(((check(issued) ?? []) as { student_id: string; qr_code: string }[]).map((c) => [c.student_id, c.qr_code]));
  const prof = new Map(((check(profiles) ?? []) as { student_id: string; blood_group: string | null; permanent_address: string | null; current_address: string | null }[]).map((p) => [p.student_id, p]));
  const phones = (check(guardians) ?? []) as unknown as { student_id: string; relation: string; guardians: { phone: string } | { phone: string }[] | null }[];
  const cards = await Promise.all(students.map(async (s) => {
    const mine = phones.filter((g) => g.student_id === s.id);
    const phone = one((mine.find((g) => g.relation === "Father") ?? mine[0])?.guardians)?.phone ?? "";
    const p = prof.get(s.id);
    const photo = photos.has(s.id) ? await privateLink(PHOTO_BUCKET, photoPath(inst, s.id)).then((l) => l.url, () => "") : "";
    return { id: s.id, name: s.name, registration_no: s.registration_no, class_label: s.class_label, blood_group: p?.blood_group ?? "", parent_phone: phone === "-" ? "" : phone, address: p?.permanent_address ?? p?.current_address ?? "", bus_route: buses.get(s.id) ?? "", qr_code: qrText(codes.get(s.id), s.registration_no), photo_url: photo };
  }));
  return { settings, cards };
}
