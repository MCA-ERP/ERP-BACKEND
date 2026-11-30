import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { schoolTextChannels, sendSchoolText } from "../messaging/messaging.service";
import { whatsappRefusals } from "../parent/parent-profile.service";

/**
 * Health messages to a child's own parents: in the parent app, and by SMS / WhatsApp when the school's plan has it and
 * the platform has set the provider up. The words never carry a diagnosis, a medicine or anything said in counselling:
 * school office screens and phone networks can see messages. Subjects start with "Health ·" (Sent Messages).
 */
export const SUBJECT = {
  visit: "Health · Medical room visit",
  vaccine: "Health · Vaccination due",
  consentAsk: "Health · Medicine consent needed",
  consent: "Health · Medicine consent",
  update: "Health · Your health update",
  counselling: "Health · Counselling request",
  screening: "Health · Screening result",
  incident: "Health · School incident",
} as const;

export interface Sender { profile: string | null; mods: string[] }
type Person = { phone: string | null };

export async function tellFamily(inst: string, studentId: string, subject: string, body: string, from: Sender, options: { text?: boolean; /** the message template, for a portal other than health */ key?: string } = {}): Promise<{ app: number; texted: number }> {
  const student = check(await supabaseAdmin.from("students").select("id").eq("id", studentId).eq("institution_id", inst).maybeSingle());
  if (!student) return { app: 0, texted: 0 };
  const links = (check(await supabaseAdmin.from("student_guardians").select("guardian_id, guardians:guardian_id!inner(institution_id, phone)").eq("student_id", studentId).eq("guardians.institution_id", inst).limit(20)) ?? []) as unknown as { guardian_id: string; guardians: Person | Person[] }[];
  if (!links.length) return { app: 0, texted: 0 };
  let texted = 0; const channelOf = new Map<string, string>();
  if (options.text) {
    try {
      const key = options.key ?? "health_alert";
      const channels = (await schoolTextChannels(key)).filter((c) => from.mods.includes(c === "sms" ? "sms_whatsapp" : "whatsapp"));
      if (channels.length) {
        const refused = channels.includes("whatsapp") ? await whatsappRefusals(inst) : new Set<string>();
        for (const l of links) {
          const phone = (Array.isArray(l.guardians) ? l.guardians[0] : l.guardians)?.phone;
          if (!phone || phone === "-") continue;
          const used: string[] = [];
          for (const channel of channels) {
            if (channel === "whatsapp" && refused.has(l.guardian_id)) continue;
            const n = await sendSchoolText({ key, institutionId: inst, channels: [channel], phones: [phone], variables: { message: body }, relatedId: studentId, createdBy: from.profile ?? "" });
            if (n) { texted += n; used.push(channel === "sms" ? "SMS" : "WhatsApp"); }
          }
          if (used.length) channelOf.set(l.guardian_id, ["App", ...used].join(" + "));
        }
      }
    } catch (err) {
      // a text that cannot go out never stops the app message or the record being saved
      console.error("Parent text failed:", err instanceof Error ? err.message : err);
    }
  }
  check(await supabaseAdmin.from("parent_messages").insert(links.map((l) => ({ institution_id: inst, kind: "notification", guardian_id: l.guardian_id, student_id: studentId, subject, body: body.slice(0, 2000), channel: channelOf.get(l.guardian_id) ?? "App", created_by: from.profile }))).select("id"));
  return { app: links.length, texted };
}

export type VisitState = "In clinic" | "Back to class" | "Sent home" | "Hospital";
/** What parents hear about a medical room visit: where the child is, not why. */
export function visitWords(child: string, state: VisitState, at: string) {
  if (state === "In clinic") return `${child} came to the school medical room at ${at} and is resting there. Please call the school nurse.`;
  if (state === "Sent home") return `${child} is being sent home from the school medical room. Please collect your child or call the school nurse.`;
  if (state === "Hospital") return `${child} is being taken to hospital from school. Please call the school now.`;
  return `${child} visited the school medical room at ${at} and is back in class.`;
}
/** Tells the family about a visit; the visit itself is already saved, so a failure here is only logged. */
export async function tellVisit(inst: string, studentId: string, child: string, state: VisitState, at: string, from: Sender) {
  try { return await tellFamily(inst, studentId, SUBJECT.visit, visitWords(child, state, at), from, { text: true }); }
  catch (err) { console.error("Visit alert failed:", err instanceof Error ? err.message : err); return { app: 0, texted: 0 }; }
}
