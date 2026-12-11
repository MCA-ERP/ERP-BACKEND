import { afterEach, describe, expect, it, vi } from "vitest";
import { schoolCache, TABLE_TAG } from "./school-cache";
import { noticeWrite } from "./write-watch";

const counting = () => { let n = 0; return { load: async () => ++n, calls: () => n }; };

describe("a school's short-lived copy", () => {
  afterEach(() => vi.useRealTimers());

  it("is read once for everyone who asks together, and again only after it expires", async () => {
    vi.useFakeTimers();
    const c = schoolCache<number>(["roster"], 15_000); const k = counting();
    expect(await Promise.all([c.get("school-a", k.load), c.get("school-a", k.load), c.get("school-a", k.load)])).toEqual([1, 1, 1]);
    expect(await c.get("school-a", k.load)).toBe(1);
    vi.advanceTimersByTime(15_001);
    expect(await c.get("school-a", k.load)).toBe(2);
  });
  it("keeps one school's copy apart from another's", async () => {
    const c = schoolCache<number>(["roster"], 15_000); const k = counting();
    expect(await c.get("a", k.load)).toBe(1);
    expect(await c.get("b", k.load)).toBe(2);
    expect(await c.get("a", k.load)).toBe(1);
  });
  it("is dropped when this API writes a table it depends on, and only then", async () => {
    const roster = schoolCache<number>(["roster"], 60_000); const hostel = schoolCache<number>(["hostel", "roster"], 60_000); const gate = schoolCache<number>(["gate"], 60_000);
    const r = counting(); const h = counting(); const g = counting();
    await roster.get("s", r.load); await hostel.get("s", h.load); await gate.get("s", g.load);
    noticeWrite("PATCH", "https://project.supabase.co/rest/v1/hostel_allocations?id=eq.1");
    await roster.get("s", r.load); await hostel.get("s", h.load); await gate.get("s", g.load);
    expect([r.calls(), h.calls(), g.calls()]).toEqual([1, 2, 1]);
    noticeWrite("POST", "https://project.supabase.co/rest/v1/students");
    await roster.get("s", r.load); await hostel.get("s", h.load);
    expect([r.calls(), h.calls()]).toEqual([2, 3]);
    noticeWrite("PATCH", "https://project.supabase.co/rest/v1/gate_alerts?id=eq.2");
    await gate.get("s", g.load);
    expect(g.calls()).toBe(2);
  });
  it("is not dropped by a read, or by an unrelated table", async () => {
    const c = schoolCache<number>(["roster"], 60_000); const k = counting();
    await c.get("s", k.load);
    noticeWrite("GET", "https://project.supabase.co/rest/v1/students");
    noticeWrite("POST", "https://project.supabase.co/rest/v1/fee_payments");
    await c.get("s", k.load);
    expect(k.calls()).toBe(1);
  });
  it("is not put back by a read that started before the change", async () => {
    const c = schoolCache<string>(["roster"], 60_000);
    let release!: (v: string) => void;
    const slow = c.get("s", () => new Promise<string>((r) => { release = r; }));
    noticeWrite("POST", "https://project.supabase.co/rest/v1/student_enrollments");
    release("old");
    expect(await slow).toBe("old");
    expect(await c.get("s", async () => "new")).toBe("new");
  });
  it("lists the tables the student list is made from", () => {
    for (const t of ["students", "student_enrollments", "grades", "sections", "academic_years"]) expect(TABLE_TAG[t]).toBe("roster");
    expect(TABLE_TAG.hostel_beds).toBe("hostel");
  });
});
