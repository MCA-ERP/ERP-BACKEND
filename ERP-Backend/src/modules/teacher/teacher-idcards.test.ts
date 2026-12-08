import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../db/client", () => ({ supabaseAdmin: {} }));
vi.mock("./teacher.service", () => ({ mySections: async () => ({ ids: ["mine", "other"], classTeacherOf: ["mine"] }), sectionMap: async () => new Map(), secLabel: () => "Class 5 A" }));
vi.mock("./teacher-classes.service", () => ({ pupils: async (_inst: string, secs: string[]) => (secs.includes("mine") ? [{ id: "asha", section_id: "mine" }, { id: "ravi", section_id: "mine" }] : []) }));
const generateCards = vi.fn(async (_inst: string, ids: string[]) => ({ generated: ids.length }));
vi.mock("../school/student-mgmt.service", () => ({ generateCards: (i: string, ids: string[]) => generateCards(i, ids), idSettings: async () => ({}), roster: async () => ({ items: [{ id: "asha" }] }) }));
const saveIdPhoto = vi.fn(async () => ({ ok: true }));
const printData = vi.fn(async () => ({ settings: {}, cards: [] }));
vi.mock("../school/id-photo.service", () => ({ saveIdPhoto: (...a: unknown[]) => saveIdPhoto(...(a as [])), printData: (...a: unknown[]) => printData(...(a as [])), withPhoto: async () => new Set(["asha"]) }));

import * as idc from "./teacher-idcards.service";

describe("class teacher ID cards", () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it("refuses a student who is not in the teacher's own class, for photo, generate and print", async () => {
    await expect(idc.savePhoto("school", "me", "someone-else", Buffer.from([1]))).rejects.toMatchObject({ status: 403 });
    await expect(idc.generate("school", "me", ["asha", "someone-else"])).rejects.toMatchObject({ status: 403 });
    await expect(idc.print("school", "me", ["someone-else"])).rejects.toMatchObject({ status: 403 });
    expect(saveIdPhoto).not.toHaveBeenCalled();
    expect(generateCards).not.toHaveBeenCalled();
    expect(printData).not.toHaveBeenCalled();
  });

  it("generates only after the photo is uploaded", async () => {
    await expect(idc.generate("school", "me", ["ravi"])).rejects.toMatchObject({ status: 400 });
    await expect(idc.generate("school", "me", [])).rejects.toMatchObject({ status: 400 });
    await expect(idc.generate("school", "me", ["asha"])).resolves.toEqual({ generated: 1 });
  });

  it("sends a teacher's photo to School Admin for review", async () => {
    const data = Buffer.from([1]);
    await idc.savePhoto("school", "me", "asha", data);
    expect(saveIdPhoto).toHaveBeenCalledWith("school", "asha", data, "Pending review");
  });
});
