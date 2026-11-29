import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ rows: [] as unknown[], filters: [] as [string, string, unknown][] }));
vi.mock("../../../db/client", () => ({
  supabaseAdmin: {
    from: (table: string) => {
      const q = {
        select: () => q,
        order: () => q,
        limit: () => q,
        eq: (column: string, value: unknown) => { h.filters.push([table, column, value]); return q; },
        then: (done: (r: unknown) => unknown) => done({ data: table === "academic_years" ? [{ id: "y1", name: "2026-2027", is_current: true }] : h.rows, error: null }),
      };
      return q;
    },
  },
}));

import { rosterStudent } from "./student-mgmt.service";

const id = "22222222-0000-4000-8000-000000000001";
const enrolment = (deleted_at: string | null = null, student = id) => ({
  id: "e1", student_id: student, roll_no: "4", status: "Enrolled", grade_id: "g1", section_id: "s1", grades: { name: "Class 5", sort_order: 5 }, sections: { name: "A" },
  students: { id: student, registration_no: "R1", first_name: "Asha", last_name: "Rao", gender: "F", status: "Enrolled", deleted_at },
});

beforeEach(() => {
  h.rows = [enrolment()];
  h.filters = [];
});

describe("rosterStudent", () => {
  it("reads only this student, of this school, this year", async () => {
    expect(await rosterStudent("inst-1", id)).toMatchObject({ id, name: "Asha Rao", class_label: "Class 5 A", status: "Enrolled" });
    const asked = h.filters.filter(([t]) => t === "student_enrollments").map(([, c, v]) => `${c}=${v}`);
    expect(asked).toEqual(["institution_id=inst-1", "academic_year_id=y1", `student_id=${id}`]);
  });
  it("finds nobody for a removed student or someone else's row", async () => {
    h.rows = [enrolment("2026-01-01")];
    expect(await rosterStudent("inst-1", id)).toBeUndefined();
    h.rows = [enrolment(null, "22222222-0000-4000-8000-000000000002")];
    expect(await rosterStudent("inst-1", id)).toBeUndefined();
  });
  it("does not ask the database about something that is not an id", async () => {
    expect(await rosterStudent("inst-1", "1 or 1=1")).toBeUndefined();
    expect(h.filters).toEqual([]);
  });
});
