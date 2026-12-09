import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { insertPass } from "../gate/gate-passes.service";
import { family } from "./parent-core";

/**
 * Gate passes the front office raises for a child. The parent says yes or no here; a yes puts the pass on the security
 * desk's own records, where it shows as "may leave" and in the desk's notifications.
 */
const COLS = "id, code, student_id, person_name, class_dept, section, admission_no, pass_kind, reason, out_time, in_time, picked_up_by, pass_date, status, created_at";
interface Row { id: string; code: string; student_id: string | null; person_name: string; class_dept: string | null; section: string | null; admission_no: string | null; pass_kind: string; reason: string; out_time: string | null; in_time: string | null; picked_up_by: string | null; pass_date: string; status: string }
const hm = (t: string | null) => (t ? t.slice(0, 5) : "");

export async function myGatePasses(inst: string, me: string) {
  const fam = await family(inst, me);
  const ids = fam.children.map((c) => c.id);
  if (!ids.length) return { items: [] };
  const rows = (check(await supabaseAdmin.from("fo_gate_passes").select(COLS).eq("institution_id", inst).in("student_id", ids).order("created_at", { ascending: false }).limit(60)) ?? []) as unknown as Row[];
  return { items: rows.map((r) => ({ id: r.id, code: r.code, child: fam.children.find((c) => c.id === r.student_id)?.first_name ?? r.person_name, kind: r.pass_kind, date: r.pass_date, out_time: hm(r.out_time), in_time: hm(r.in_time), reason: r.reason, status: r.status === "Awaiting parent" ? "Waiting for you" : r.status })) };
}

export async function decideGatePass(inst: string, me: string, id: string, input: unknown) {
  const { decision } = z.object({ decision: z.enum(["approve", "reject"]) }).strict().parse(input);
  const fam = await family(inst, me);
  const p = check(await supabaseAdmin.from("fo_gate_passes").select(COLS).eq("id", id).eq("institution_id", inst).maybeSingle()) as unknown as Row | null;
  if (!p || !p.student_id || !fam.children.some((c) => c.id === p.student_id)) throw new HttpError(404, "Gate pass not found.");
  if (p.status !== "Awaiting parent") throw new HttpError(409, "This gate pass has already been answered.");
  if (decision === "reject") {
    check(await supabaseAdmin.from("fo_gate_passes").update({ status: "Rejected" }).eq("id", id).eq("institution_id", inst).eq("status", "Awaiting parent").select("id"));
    return { status: "Rejected" };
  }
  const back = p.in_time ? ` · back by ${hm(p.in_time)}` : "";
  const pass = await insertPass(inst, "Student", {
    person_ref: p.student_id, name: p.person_name, class_dept: [p.class_dept, p.section].filter(Boolean).join(" "), reason: `${p.reason} · ${p.pass_kind}${back}`.slice(0, 160),
    out_at: p.out_time ? hm(p.out_time) : null, picked_up_by: p.picked_up_by ?? "", pass_date: p.pass_date, status: "Expected",
  });
  check(await supabaseAdmin.from("fo_gate_passes").update({ status: "Expected", gate_pass_id: pass.id }).eq("id", id).eq("institution_id", inst).eq("status", "Awaiting parent").select("id"));
  return { status: "Expected", code: pass.code };
}
