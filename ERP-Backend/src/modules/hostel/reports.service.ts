import { nice } from "./hostel-rules";
import { floorPlan, hostelCards, residents } from "./rooms.service";
import { mealCount, plans, weeklyMenu } from "./mess.service";
import { complaints } from "./complaints.service";

/** Reports & Downloads: occupancy and complaints at a glance, and four reports as Excel, CSV or PDF. */
export type Cell = string | number;
export interface Sheet { filename: string; header: string[]; rows: Cell[][] }
/** Complaints counted by category, the most first. */
export function byCategory(list: { category: string }[]) {
  const n = new Map<string, number>(); for (const c of list) n.set(c.category, (n.get(c.category) ?? 0) + 1);
  return [...n.entries()].map(([category, count]) => ({ category, count })).sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));
}
/** Several small tables in one sheet: each starts with its section name in the first column. */
const section = (name: string, rows: Cell[][]) => rows.map((r) => [name, ...r]);
const pad = (rows: Cell[][], width: number) => rows.map((r) => [...r, ...Array<Cell>(Math.max(0, width - r.length)).fill("")]);

const BUILD: Record<string, (inst: string, mods: string[]) => Promise<Sheet>> = {
  occupancy: async (inst) => {
    const [h, f] = await Promise.all([hostelCards(inst), floorPlan(inst)]);
    const rows: Cell[][] = [
      ...h.items.map((x) => [x.name, "All rooms", "", x.beds, x.occupied, x.free, x.blocked]),
      ...f.hostels.flatMap((x) => x.floors.flatMap((fl) => fl.rooms.map((r) => { const n = (s: string) => r.beds.filter((b) => b.state === s).length; return [x.name, r.code, r.type, r.beds.length, n("Occupied"), n("Vacant"), n("Blocked")]; }))),
    ];
    return { filename: "hostel-room-occupancy", header: ["Hostel", "Room", "Type", "Beds", "Used", "Free", "Blocked"], rows };
  },
  residents: async (inst, mods) => ({ filename: "hostel-residents", header: ["Student", "Class", "Admission no.", "Hostel", "Bed", "Mess plan", "Diet", "Home", "Parent", "Mobile", "Now"], rows: (await residents(inst, mods)).items.map((r) => [r.student, r.class_label, r.registration_no, r.hostel, r.bed, r.meal_plan, r.diet, r.home_town, r.parent, r.mobile, r.now]) }),
  mess: async (inst, mods) => {
    const [menu, count, plan] = await Promise.all([weeklyMenu(inst), mealCount(inst, mods), plans(inst)]);
    const rows: Cell[][] = [
      ...section("Weekly menu", menu.rows.map((r) => [r.name, r.breakfast, r.lunch, r.snacks, r.dinner])),
      ...section(`Meal count ${nice(count.date)}`, count.meals.map((m) => [m.meal, m.menu, count.diets.Veg, count.diets["Non-veg"], count.diets.Jain, count.eating])),
      ...section("Special diets", count.special.map((s) => [s.student, s.class_label, s.diet, s.plan, s.hostel])),
      ...section("Billing", plan.items.map((p) => [p.name, p.meals, p.per_month ?? "", p.residents, p.monthly ?? ""])),
    ];
    return { filename: "hostel-mess", header: ["Section", "1", "2", "3", "4", "5", "6"], rows: pad(rows, 7) };
  },
  complaints: async (inst) => {
    const c = await complaints(inst);
    const rows: Cell[][] = [
      ...section("Complaint", c.items.map((x) => [x.code, x.student, x.bed, x.category, x.issue, x.assigned_to, x.status, nice(x.raised_at)])),
      ...section("Total", byCategory(c.items).map((x) => [x.category, x.count])),
    ];
    return { filename: "hostel-complaints", header: ["Section", "Ref. / Category", "From / Count", "Bed", "Category", "Problem", "With", "Status", "Raised"], rows: pad(rows, 9) };
  },
};
export const REPORTS = Object.keys(BUILD);

export async function overview(inst: string, mods: string[]) {
  const [h, c, sheets] = await Promise.all([hostelCards(inst), complaints(inst), Promise.all(REPORTS.map(async (key) => [key, await BUILD[key]!(inst, mods)] as const))]);
  return { occupancy: h.items.map((x) => ({ name: x.name, pct: x.pct })), categories: byCategory(c.items), files: Object.fromEntries(sheets) as Record<string, Sheet> };
}
