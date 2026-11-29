import { describe, expect, it } from "vitest";
import fs from "fs";
import path from "path";
import { linkRelation, parseLink, sameChild } from "./parent-extra.service";

describe("approving a parent's Link child request", () => {
  it("reads the child's name and admission number from the request", () => {
    expect(parseLink("Navya Sri · admission no. TIRST001 · Nursery")).toEqual({ name: "Navya Sri", admission_no: "TIRST001" });
    expect(parseLink("please add my son")).toBeNull();
  });
  it("links only when the name agrees with the student on that admission number", () => {
    expect(sameChild("Navya Sri", "Navya sri Nowduri")).toBe(true);
    expect(sameChild("Navyasri Nowduri", "Navya Sri Nowduri")).toBe(true);
    expect(sameChild("Aarav", "Navya Sri Nowduri")).toBe(false);
    expect(sameChild("Ravi", "R Kumar")).toBe(false);
    expect(sameChild("", "Navya")).toBe(false);
  });
  it("keeps the parent's relation unless this child already has it", () => {
    expect(linkRelation(["Mother"], ["Father"])).toBe("Mother");
    expect(linkRelation(["Father"], ["Father"])).toBe("Guardian");
    expect(linkRelation([], [])).toBe("Guardian");
  });
  it("finds the student in this school only, gives no pickup right and closes the request after linking", () => {
    const src = fs.readFileSync(path.join(__dirname, "parent-extra.service.ts"), "utf8");
    expect(src).toMatch(/from\("students"\)[^\n]*eq\("institution_id", inst\)[^\n]*ilike\("registration_no"/);
    expect(src).toMatch(/can_pick_up: false/);
    expect(src.indexOf("await linkChild(")).toBeLessThan(src.lastIndexOf('from("parent_requests").update'));
  });
});
