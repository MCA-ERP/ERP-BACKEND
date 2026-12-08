import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { generateCards } from "../school/student-mgmt.service";
import { printData, saveIdPhoto, withPhoto } from "../school/id-photo.service";
import { pupils } from "./teacher-classes.service";
import { mySections, secLabel, sectionMap } from "./teacher.service";

/** ID cards for the class teacher's own class: photos, generating and printing. */
async function myClass(inst: string, me: string) {
  const { classTeacherOf } = await mySections(inst, me);
  const [students, secs] = await Promise.all([pupils(inst, classTeacherOf), sectionMap(inst, classTeacherOf)]);
  return { sections: classTeacherOf.map((id) => ({ id, label: secLabel(secs.get(id) ?? null) })), students };
}

/** Throws unless every id is a student of the teacher's own class. */
async function requireMine(inst: string, me: string, ids: string[]) {
  const mine = new Set((await myClass(inst, me)).students.map((s) => s.id));
  if (!ids.every((id) => mine.has(id))) throw new HttpError(403, "You can only do this for your own class.");
}

export async function list(inst: string, me: string) {
  const { sections, students } = await myClass(inst, me);
  const [photos, cards] = await Promise.all([withPhoto(inst), supabaseAdmin.from("stu_id_cards").select("student_id").eq("institution_id", inst).limit(10000)]);
  const made = new Set(((check(cards) ?? []) as { student_id: string }[]).map((c) => c.student_id));
  return { sections, items: students.map((s) => ({ id: s.id, section_id: s.section_id, roll_no: s.roll_no, name: s.name, registration_no: s.registration_no, has_photo: photos.has(s.id), generated: made.has(s.id) })) };
}

/** School Admin reviews a photo a teacher uploads; it can be printed meanwhile. */
export async function savePhoto(inst: string, me: string, studentId: string, data: Buffer) {
  await requireMine(inst, me, [studentId]);
  return saveIdPhoto(inst, studentId, data, "Pending review");
}

export async function generate(inst: string, me: string, ids: string[]) {
  if (!ids.length) throw new HttpError(400, "Choose at least one student.");
  await requireMine(inst, me, ids);
  const photos = await withPhoto(inst);
  if (!ids.every((id) => photos.has(id))) throw new HttpError(400, "Upload the photo first.");
  return generateCards(inst, ids);
}

export async function print(inst: string, me: string, ids: string[]) {
  await requireMine(inst, me, ids);
  return printData(inst, ids);
}
