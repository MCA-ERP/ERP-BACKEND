import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { admissionYear } from "../admissions/admissions.service";
import type { Group } from "./access";
import { gather, pct, sum, today, type Row } from "./facts";
import { outstanding } from "./performance.service";
import { strength } from "./planning.service";
import { alerts, comparison } from "./views.service";

/**
 * The committee's reports: four tables to download and a one-page brief. Both are written from the same school totals
 * the other pages show, narrowed to the figures the login's role may see. No person is named.
 */
export interface Sheet { key: string; title: string; note: string; head: string[]; rows: (string | number)[][] }

const lakh = (n: number) => { const a = Math.abs(n), s = n < 0 ? "−" : ""; return a >= 10_000_000 ? `${s}₹${(a / 10_000_000).toFixed(2)} Cr` : a >= 100_000 ? `${s}₹${(a / 100_000).toFixed(1).replace(/\.0$/, "")}L` : `${s}₹${a.toLocaleString("en-IN")}`; };
const num = (n: number) => n.toLocaleString("en-IN");
const date = (d: string, opts: Intl.DateTimeFormatOptions = { day: "numeric", month: "short" }) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-IN", { ...opts, timeZone: "UTC" });
const monthName = (m: string) => date(`${m}-01`, { month: "short", year: "numeric" });
const list = (parts: string[]) => (parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts.join(""));
const lines = (all: { name: string; amount: number }[]) => { const m = new Map<string, number>(); for (const l of all) m.set(l.name, (m.get(l.name) ?? 0) + l.amount); return [...m].sort((a, b) => b[1] - a[1]); };

function money(R: Row[]) {
  const books = R.map((r) => r.f.books).filter((b) => b !== null);
  const income = sum(books, (b) => b!.income), spending = sum(books, (b) => b!.spending);
  const expense = lines(books.flatMap((b) => b!.expense_lines));
  return { has: books.length > 0, income, spending, surplus: income - spending, income_lines: lines(books.flatMap((b) => b!.income_lines)), expense_lines: expense, salaries_pct: pct(sum(expense.filter(([n]) => /salar|wage/i.test(n)), ([, v]) => v), spending) };
}

async function tables(group: Group, R: Row[], history: { name: string; students: number }[][]): Promise<Sheet[]> {
  const compared = await comparison(group);
  const many = compared.branches.length > 1;
  const books = money(R);
  const months = new Map<string, number>();
  for (const x of R.flatMap((r) => r.f.fees?.months ?? [])) months.set(x.month, (months.get(x.month) ?? 0) + x.total);
  return [
    {
      key: "comparison", title: "Branch comparison", note: many ? "Every key measure for each branch and the whole group" : "Every key measure for the school",
      head: ["Measure", ...compared.branches, ...(many ? ["Whole group"] : [])],
      rows: compared.rows.map((r) => [r.measure, ...r.values, ...(many ? [r.whole] : [])]),
    },
    {
      key: "income", title: "Income and expenditure", note: "Consolidated accounts this academic year, with fees by month",
      head: ["Section", "Head", "Amount (₹)"],
      rows: [
        ...books.income_lines.map(([n, v]) => ["Income", n, v]),
        ...books.expense_lines.map(([n, v]) => ["Expenditure", n, v]),
        ...(books.has ? [["Total", "Income", books.income], ["Total", "Expenditure", books.spending], ["Total", "Surplus", books.surplus]] : []),
        ...[...months].sort(([a], [b]) => (a < b ? -1 : 1)).map(([m, v]) => ["Fees by month", monthName(m), v]),
      ],
    },
    {
      key: "academics", title: "Academic performance", note: "Latest test averages by branch and attendance by month",
      head: ["Measure", "Branch", "Exam or month", "Per cent"],
      rows: [
        ...R.filter((r) => r.f.exam).map((r) => ["Test average", r.m.label, r.f.exam!.name, r.f.exam!.average]),
        ...R.flatMap((r) => (r.f.attendance?.months ?? []).filter((x) => x.total).map((x) => ["Attendance", r.m.label, monthName(x.month), pct(x.present, x.total) ?? 0])),
      ],
    },
    {
      key: "admissions", title: "Admissions and strength", note: "This year's admission funnel and up to five years of student strength",
      head: ["Measure", "Branch", "Step or year", "Count"],
      rows: [
        ...R.flatMap((r) => (r.f.admissions ? (["enquiries", "applications", "admitted"] as const).map((k) => ["Admissions", r.m.label, k[0].toUpperCase() + k.slice(1), r.f.admissions![k]]) : [])),
        ...R.flatMap((r, i) => history[i].map((y) => ["Student strength", r.m.label, y.name, y.students])),
      ],
    },
  ];
}

export async function reports(group: Group) {
  const R = await gather(group.members);
  const history = await Promise.all(R.map((r) => strength(r.m)));
  const ids = group.members.map((m) => m.id);
  const examined = R.filter((r) => r.f.exam);
  const admitting = R.filter((r) => r.f.admissions);
  const [sheets, dues, waiting, next, year] = await Promise.all([
    tables(group, R, history),
    R.some((r) => r.f.fees) ? outstanding(group) : Promise.resolve(null),
    alerts(group),
    examined.length ? supabaseAdmin.from("exams").select("name, starts_on, ends_on").in("institution_id", ids).gt("starts_on", today()).order("starts_on").limit(1) : Promise.resolve({ data: [], error: null }),
    admitting[0] ? admissionYear(admitting[0].m.id) : Promise.resolve(""),
  ]);
  const brief: { title: string; text: string }[] = [];

  const students = sum(R, (r) => r.f.students);
  const split = R.length > 1 ? ` (${R.map((r) => `${r.m.label} ${num(r.f.students)}`).join(" · ")})` : "";
  // last year is compared only when every school has one
  const before = history.every((h) => h.length > 1) ? sum(history, (h) => h[h.length - 2].students) : 0;
  const change = before ? Math.round(((students - before) / before) * 1000) / 10 : null;
  const marked = sum(R, (r) => r.f.attendance?.marked), present = sum(R, (r) => r.f.attendance?.present);
  brief.push({ title: "Students", text: `${num(students)} on roll${split}${change === null ? "" : change === 0 ? ", the same as last year" : `, ${change > 0 ? "up" : "down"} ${Math.abs(change)}% on last year`}.${marked ? ` Attendance ${Math.round((present / marked) * 1000) / 10}% today.` : ""}` });

  const fees = R.map((r) => r.f.fees).filter((f) => f !== null);
  if (fees.length) {
    const collected = sum(fees, (f) => f!.collected), due = collected + sum(fees, (f) => f!.owe_now);
    const sent = dues?.reminder ? `; reminders went out on ${date(dues.reminder.on)}` : "";
    brief.push({ title: "Fees", text: `${lakh(collected)} collected${due ? `, ${pct(collected, due)}% of dues to date` : ""}. ${lakh(sum(fees, (f) => f!.pending))} outstanding, ${num(sum(fees, (f) => f!.overdue_students))} students overdue${sent}.` });
  }
  const books = money(R);
  if (books.has) brief.push({ title: "Money", text: `${lakh(books.income)} income and ${lakh(books.spending)} spending this academic year, leaving a ${books.surplus < 0 ? "deficit" : "surplus"} of ${lakh(Math.abs(books.surplus))}.${books.salaries_pct ? ` Salaries are ${books.salaries_pct}% of spending.` : ""}` });

  const coming = (check(next) as { name: string; starts_on: string; ends_on: string | null }[])[0];
  const marks = [...new Set(examined.map((r) => r.f.exam!.name))].map((name) => `${name} average ${list(examined.filter((r) => r.f.exam!.name === name).map((r) => `${r.f.exam!.average}% at ${r.m.label}`))}.`).join(" ");
  const exams = coming ? `${coming.name} from ${date(coming.starts_on)}${coming.ends_on && coming.ends_on !== coming.starts_on ? ` to ${date(coming.ends_on)}` : ""}.` : "";
  if (marks || exams) brief.push({ title: "Academics", text: [marks, exams].filter(Boolean).join(" ") });

  if (admitting.length) brief.push({ title: `Admissions${year ? ` ${year}` : ""}`, text: `${num(sum(admitting, (r) => r.f.admissions!.enquiries))} enquiries, ${num(sum(admitting, (r) => r.f.admissions!.applications))} applications and ${num(sum(admitting, (r) => r.f.admissions!.admitted))} admitted so far.` });

  const unpaid = R.map((r) => r.f.payroll).filter((p) => p !== null && p.status !== "Paid");
  const month = unpaid.map((p) => p!.month).sort().pop();
  const decisions = [
    ...waiting.filter((a) => a.status === "Action needed").map((a) => `${a.what} (${a.branch})`),
    ...(month ? [`${date(`${month}-01`, { month: "long" })} payroll ${lakh(sum(unpaid.filter((p) => p!.month === month), (p) => p!.net))} net, not yet paid`] : []),
  ];
  brief.push({ title: "Decisions for the committee", text: decisions.length ? `${decisions.join("; ")}.` : "Nothing is waiting for a decision." });

  return { prepared: today(), reports: sheets, brief };
}
