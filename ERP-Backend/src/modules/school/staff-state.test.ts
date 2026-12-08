import { beforeEach, describe, expect, it, vi } from "vitest";

const people = vi.hoisted(() => [
  { id: "teacher", school: "school-1", roles: { name: "Teacher" } },
  { id: "head", school: "school-1", roles: { name: "Principal" } },
  { id: "child", school: "school-1", roles: { name: "Student" } },
  { id: "elsewhere", school: "school-2", roles: { name: "Teacher" } },
]);
vi.mock("../../../db/client", () => ({
  supabaseAdmin: {
    from: () => ({ select: () => ({ eq: (_c: string, school: string) => ({ order: () => ({ limit: async () => ({ data: people.filter((p) => p.school === school), error: null }) }) }) }) }),
  },
}));
const setAccountState = vi.fn(async () => ({ ok: true }));
vi.mock("../admin/users-mgmt.service", () => ({ setAccountState: (...a: unknown[]) => setAccountState(...(a as [])) }));

import { setStaffState } from "./hr.service";

const actor = { profileId: "me", name: "Office" };
const off = (id: string, role: string) => setStaffState("school-1", id, { state: "disable" }, actor, role);

describe("turning a staff member's sign-in off", () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it("works for staff of the same school", async () => {
    await off("teacher", "HR");
    expect(setAccountState).toHaveBeenCalledWith("teacher", "disable", actor, "HR");
  });

  it("never reaches another school, or a student", async () => {
    await expect(off("elsewhere", "InstitutionAdmin")).rejects.toMatchObject({ status: 404 });
    await expect(off("child", "InstitutionAdmin")).rejects.toMatchObject({ status: 404 });
    expect(setAccountState).not.toHaveBeenCalled();
  });

  it("leaves senior accounts to the School Admin", async () => {
    await expect(off("head", "VicePrincipal")).rejects.toMatchObject({ status: 403 });
    expect(setAccountState).not.toHaveBeenCalled();
    await off("head", "InstitutionAdmin");
    expect(setAccountState).toHaveBeenCalledOnce();
  });
});
