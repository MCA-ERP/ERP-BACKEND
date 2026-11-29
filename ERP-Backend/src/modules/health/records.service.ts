import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { privateLink } from "../../lib/private-files";
import * as cam from "../school/campus.service";
import * as h2 from "../school/health2.service";
import { currentYear } from "../school/student-mgmt.service";
import { whoAmI } from "../teacher/teacher.service";
import { alertOf, doseRefusal, need132, parseConsent, ready132, said, today } from "./health-rules";
import { SUBJECT, tellFamily, type Sender } from "./health-notify";
import { dosesSince, enrolled, healthRows, medicines, one, parentRequests, parentsOf, student } from "./health-data";

/** Medical records: health profiles, alerts, vaccinations, medicines and what parents send. */
const uid = z.string().uuid("Invalid id.");

// ═════════════ health profiles ═════════════
export async function profiles(inst: string) {
  const [people, rows, year] = await Promise.all([enrolled(inst), healthRows(inst), currentYear(inst)]);
  const H = new Map(rows.map((r) => [r.student_id, r]));
  const since = (year as { start_date?: string } | null)?.start_date ?? `${today().slice(0, 4)}-01-01`;
  const items = people.map((p) => {
    const h = H.get(p.id);
    return {
      id: p.id, name: p.name, class_label: p.class_label, registration_no: p.registration_no, has_profile: !!h,
      blood_group: h?.blood_group ?? "", allergies: said(h?.allergies), severe_allergy: !!h?.severe_allergy && !!said(h?.allergies), conditions: said(h?.conditions),
      doctor_name: h?.doctor_name ?? "", doctor_phone: h?.doctor_phone ?? "", insurance: h?.insurance ?? "", care_note: h?.care_note ?? "",
      contact1_name: h?.contact1_name ?? "", contact1_mobile: h?.contact1_mobile ?? "", contact2_name: h?.contact2_name ?? "", contact2_mobile: h?.contact2_mobile ?? "", updated_on: h?.updated_on ?? null,
    };
  });
  const have = items.filter((i) => i.has_profile);
  return {
    can_add_details: await ready132(),
    counts: { students: have.length, allergies: items.filter((i) => i.allergies).length, severe: items.filter((i) => i.severe_allergy).length, conditions: items.filter((i) => i.conditions).length, stale: have.filter((i) => (i.updated_on ?? "") < since).length },
    items,
  };
}
/** One student's whole record, for "Open". */
export async function profile(inst: string, id: string) {
  const s = await student(inst, uid.parse(id));
  const [all, vax, visits, incidents, screens, meds] = await Promise.all([
    profiles(inst),
    supabaseAdmin.from("student_vaccines").select("vaccine, status").eq("institution_id", inst).eq("student_id", s.id),
    supabaseAdmin.from("medical_visits").select("visit_date, in_time, complaint, treatment, status").eq("institution_id", inst).eq("student_id", s.id).order("visit_date", { ascending: false }).limit(20),
    supabaseAdmin.from("first_aid").select("code, incident_date, what, severity, status").eq("institution_id", inst).eq("student_id", s.id).order("incident_date", { ascending: false }).limit(20),
    supabaseAdmin.from("health_screenings").select("screened_on, height_cm, weight_kg, vision, checkup, status").eq("institution_id", inst).eq("student_id", s.id).order("screened_on", { ascending: false }).limit(10),
    medicines(inst, { student: s.id }),
  ]);
  return {
    profile: all.items.find((i) => i.id === s.id)!,
    vaccines: (check(vax) ?? []) as { vaccine: string; status: string }[],
    visits: (check(visits) ?? []) as { visit_date: string; in_time: string | null; complaint: string; treatment: string; status: string }[],
    incidents: (check(incidents) ?? []) as { code: string; incident_date: string; what: string; severity: string; status: string }[],
    screenings: (check(screens) ?? []) as { screened_on: string; height_cm: number | null; weight_kg: number | null; vision: string; checkup: string; status: string }[],
    medicines: meds.map((m) => ({ medicine: m.medicine, dose_when: m.dose_when, until: m.until, consent: m.consent, status: m.status })),
  };
}
export const saveProfile = (inst: string, id: string, input: unknown) => cam.saveHealth(inst, uid.parse(id), input);

// ═════════════ alerts ═════════════
export async function alerts(inst: string) {
  const [people, rows] = await Promise.all([enrolled(inst), healthRows(inst)]);
  const H = new Map(rows.map((r) => [r.student_id, r]));
  const watch = people.flatMap((p) => { const a = alertOf(H.get(p.id)); return a ? [{ p, a }] : []; });
  const parents = await parentsOf(inst, watch.map((w) => w.p.id));
  return {
    items: watch.map(({ p, a }) => ({ id: p.id, name: p.name, class_label: p.class_label, registration_no: p.registration_no, alert: a.alert, what_to_do: a.what_to_do, severe: a.severe, parent: parents.get(p.id)?.name ?? "", mobile: parents.get(p.id)?.mobile ?? "" })),
  };
}

// ═════════════ vaccinations ═════════════
/** The register's columns; the school may keep older vaccines on a record, which the School Admin page still shows. */
export const REGISTER = ["BCG", "Hepatitis B", "MMR", "DPT booster 2", "Typhoid", "Td", "HPV"] as const;
export async function vaccinations(inst: string) {
  const [people, rows] = await Promise.all([enrolled(inst), supabaseAdmin.from("student_vaccines").select("student_id, vaccine, status").eq("institution_id", inst).in("vaccine", [...REGISTER]).limit(60000)]);
  const V = new Map(((check(rows) ?? []) as { student_id: string; vaccine: string; status: string }[]).map((r) => [`${r.student_id}|${r.vaccine}`, r.status]));
  const items = people.map((p) => ({ id: p.id, name: p.name, class_label: p.class_label, registration_no: p.registration_no, vax: Object.fromEntries(REGISTER.map((n) => [n, V.get(`${p.id}|${n}`) ?? "Not due"])) as Record<string, string> }));
  const dueOf = (name: string) => items.filter((i) => i.vax[name] === "Due").length;
  return { vaccines: [...REGISTER], counts: { students: items.filter((i) => Object.values(i.vax).includes("Due")).length, typhoid: dueOf("Typhoid"), td: dueOf("Td") }, items };
}
export const remind = (inst: string, id: string, from: Sender) => cam.remindParent(inst, uid.parse(id), from);
export async function markGiven(inst: string, id: string, input: unknown) {
  const { vaccines } = z.object({ vaccines: z.array(z.enum(REGISTER)).min(1, "Choose the vaccine given.") }).strict().parse(input);
  const s = await student(inst, uid.parse(id));
  const due = ((check(await supabaseAdmin.from("student_vaccines").select("vaccine").eq("institution_id", inst).eq("student_id", s.id).eq("status", "Due")) ?? []) as { vaccine: string }[]).map((r) => r.vaccine);
  if (vaccines.some((v) => !due.includes(v))) throw new HttpError(409, "Only a dose that is due can be marked given.");
  return cam.saveVaccines(inst, s.id, { vax: Object.fromEntries(vaccines.map((v) => [v, "Given"])) });
}

// ═════════════ medication and consent ═════════════
export async function register(inst: string) {
  const on = today();
  const [meds, people] = await Promise.all([medicines(inst, { from: on }), enrolled(inst)]);
  const K = new Map(people.map((p) => [p.id, p]));
  const doses = await dosesSince(meds.map((m) => m.id), on);
  return {
    date: on,
    students: people.map((p) => ({ id: p.id, name: `${p.name} · ${p.class_label}` })),
    items: meds.filter((m) => K.has(m.student_id)).map((m) => {
      const p = K.get(m.student_id)!; const mine = doses.filter((d) => d.medication_id === m.id);
      return {
        id: m.id, student: p.name, class_label: p.class_label, registration_no: p.registration_no, medicine: m.medicine, dose: m.dose ?? "", dose_when: m.dose_when, starts: m.starts ?? null, until: m.until, consent: m.consent, consent_by: m.consent_by ?? "",
        given: mine.map((d) => ({ at: d.given_at, by: d.given_by })),
        // why it can't be ticked now, if it can't
        blocked: doseRefusal(m, mine),
      };
    }).sort((a, b) => Number(!a.consent) - Number(!b.consent) || a.dose_when.localeCompare(b.dose_when) || a.student.localeCompare(b.student)),
  };
}
export const addMedicine = async (inst: string, me: string, input: unknown) => h2.addMedication(inst, input, (await whoAmI(inst, me)).name);
export const giveDose = async (inst: string, me: string, id: string) => h2.giveDose(inst, uid.parse(id), { given_by: (await whoAmI(inst, me)).name });
export async function askConsent(inst: string, id: string, from: Sender) {
  const m = check(await supabaseAdmin.from("medication_records").select("id, student_id, consent, status").eq("institution_id", inst).eq("id", uid.parse(id)).maybeSingle()) as { id: string; student_id: string; consent: boolean; status: string } | null;
  if (!m) throw new HttpError(404, "Not found.");
  if (m.consent) throw new HttpError(409, "The consent is already signed.");
  if (m.status !== "Active") throw new HttpError(409, "That medication is not active.");
  const s = await student(inst, m.student_id);
  const asked = (check(await supabaseAdmin.from("parent_messages").select("id").eq("institution_id", inst).eq("student_id", s.id).eq("subject", SUBJECT.consentAsk).eq("sent_on", today()).limit(1)) ?? []) as unknown[];
  if (asked.length) throw new HttpError(409, "The parents were already asked today.");
  const sent = await tellFamily(inst, s.id, SUBJECT.consentAsk, `The school nurse needs your signed consent for a medicine for ${s.name}. Open Requests, then Medication consent, in the parent app.`, from, { text: true });
  if (!sent.app) throw new HttpError(409, "No parent is linked to this student yet.");
  return sent;
}

// ═════════════ parent consents and health updates ═════════════
export async function consents(inst: string) {
  const [rows, people, updates, docs] = await Promise.all([
    parentRequests(inst, "Medication consent"), enrolled(inst),
    supabaseAdmin.from("parent_health_updates").select("id, code, student_id, parent_name, kind, details, attachment, sent_on, status").eq("institution_id", inst).order("sent_on", { ascending: false }).limit(300),
    supabaseAdmin.from("parent_requests").select("id, attachment_name").eq("institution_id", inst).eq("req_type", "Medication consent").limit(500),
  ]);
  const K = new Map(people.map((p) => [p.id, p]));
  // the document column is newer than the requests themselves
  const files = new Map(((docs.error ? [] : docs.data ?? []) as { id: string; attachment_name: string | null }[]).map((d) => [d.id, d.attachment_name ?? ""]));
  return {
    items: rows.map((r) => { const p = K.get(r.student_id ?? ""); return { id: r.id, code: r.code, child: p?.name ?? "", class_label: p?.class_label ?? "", parent: one(r.guardians)?.full_name ?? "", details: r.details, sent_on: r.raised_on, status: r.status, document: files.get(r.id) ?? "" }; }),
    updates: ((check(updates) ?? []) as { id: string; code: string; student_id: string; parent_name: string; kind: string; details: string; attachment: string; sent_on: string; status: string }[]).map((u) => { const p = K.get(u.student_id); return { id: u.id, code: u.code, child: p?.name ?? "", class_label: p?.class_label ?? "", parent: u.parent_name, kind: u.kind, details: u.details, document: u.attachment, sent_on: u.sent_on, status: u.status }; }),
  };
}
/** A consent counts only when it came from the parent's own sign-in, for a child that parent is linked to. */
async function fromTheParent(inst: string, r: { created_by: string | null; guardian_id: string; student_id: string | null }) {
  if (!r.created_by || !r.student_id) return false;
  const [who, link] = await Promise.all([
    supabaseAdmin.from("user_profiles").select("id, roles:role_id(name)").eq("id", r.created_by).eq("institution_id", inst).maybeSingle(),
    supabaseAdmin.from("student_guardians").select("student_id").eq("guardian_id", r.guardian_id).eq("student_id", r.student_id).limit(1),
  ]);
  const p = check(who) as unknown as { roles: { name: string } | { name: string }[] | null } | null;
  return one(p?.roles)?.name === "Parent" && ((check(link) ?? []) as unknown[]).length > 0;
}
export async function decideConsent(inst: string, id: string, input: unknown, from: Sender) {
  const { action } = z.object({ action: z.enum(["approve", "decline"]) }).strict().parse(input);
  const r = check(await supabaseAdmin.from("parent_requests").select("id, code, guardian_id, student_id, details, status, created_by").eq("institution_id", inst).eq("kind", "app").eq("req_type", "Medication consent").eq("id", uid.parse(id)).maybeSingle()) as { id: string; code: string; guardian_id: string; student_id: string | null; details: string; status: string; created_by: string | null } | null;
  if (!r || !r.student_id) throw new HttpError(404, "Request not found.");
  if (r.status !== "Sent") throw new HttpError(409, "This request is already answered.");
  const s = await student(inst, r.student_id);
  const asked = parseConsent(r.details);
  if (action === "approve") {
    await need132();
    if (!(await fromTheParent(inst, r))) throw new HttpError(409, "This did not come from the parent's own app. Record the signed form under Medication & Consent instead.");
    if (!asked) throw new HttpError(409, "The medicine and dates can't be read from this request. Add it under Medication & Consent from the signed form.");
    if (asked.to < today()) throw new HttpError(409, "The dates on this consent have passed.");
  }
  // claimed once, so two people can't answer the same request
  const claim = (check(await supabaseAdmin.from("parent_requests").update({ status: action === "approve" ? "Approved" : "Declined" }).eq("id", r.id).eq("institution_id", inst).eq("status", "Sent").select("id")) ?? []) as unknown[];
  if (!claim.length) throw new HttpError(409, "This request is already answered.");
  if (action === "approve" && asked) {
    try {
      const parent = check(await supabaseAdmin.from("guardians").select("full_name").eq("id", r.guardian_id).eq("institution_id", inst).maybeSingle()) as { full_name: string } | null;
      const signed = { consent: true, consent_by: (parent?.full_name ?? "Parent").slice(0, 80), consent_at: new Date().toISOString(), starts: asked.from, until: asked.to, request_id: r.id };
      // a medicine already on the register without a signature is the one this consent signs
      const waiting = ((check(await supabaseAdmin.from("medication_records").select("id, medicine").eq("institution_id", inst).eq("student_id", s.id).eq("status", "Active").eq("consent", false).limit(50)) ?? []) as { id: string; medicine: string }[]).find((m) => m.medicine.trim().toLowerCase() === asked.medicine.toLowerCase());
      if (waiting) check(await supabaseAdmin.from("medication_records").update(signed).eq("id", waiting.id).eq("institution_id", inst).select("id"));
      else check(await supabaseAdmin.from("medication_records").insert({ institution_id: inst, student_id: s.id, medicine: asked.medicine, dose: "", dose_when: asked.dose.slice(0, 60), ...signed }).select("id"));
    } catch (err) {
      await supabaseAdmin.from("parent_requests").update({ status: "Sent" }).eq("id", r.id).eq("institution_id", inst);
      throw err;
    }
  }
  await tellFamily(inst, s.id, SUBJECT.consent, action === "approve" ? `Your medicine consent ${r.code} was approved by the school nurse.` : `Your medicine consent ${r.code} was not accepted. Please contact the school nurse.`, from).catch((err) => console.error("Consent reply failed:", err instanceof Error ? err.message : err));
  return { ok: true };
}
export async function consentDocument(inst: string, id: string) {
  const r = check(await supabaseAdmin.from("parent_requests").select("attachment_path").eq("id", uid.parse(id)).eq("institution_id", inst).eq("req_type", "Medication consent").maybeSingle()) as { attachment_path: string | null } | null;
  if (!r?.attachment_path) throw new HttpError(404, "No document is attached.");
  return privateLink("parent-request-docs", r.attachment_path);
}
export const decideUpdate = (inst: string, id: string, input: unknown, from: Sender) => cam.decideHealthUpdate(inst, uid.parse(id), input, from);
export const updateDocument = (inst: string, id: string) => cam.healthDocument(inst, uid.parse(id));
