import { describe, expect, it } from "vitest";
import { SCHOOL_MENU } from "../school/school-portal-map";
import { findPage, linkPages, pagesOf, splitFollowUps } from "./assist-extras";
import { PORTAL_MENU } from "./portal-map";

const lines = (...all: string[]) => all.join(String.fromCharCode(10));

describe("the assistant's links and next questions", () => {
  it("takes the NEXT line off the answer", () => {
    expect(splitFollowUps(lines("Five beds are free.", "", "NEXT: Who is away? | Show complaints | "))).toEqual({ text: "Five beds are free.", next: ["Who is away?", "Show complaints"] });
    expect(splitFollowUps("Five beds are free.")).toEqual({ text: "Five beds are free.", next: [] });
  });

  it("links a page named in bold, and nothing it is not sure of", () => {
    const guide = lines("Rooms", "  Floor Plan (/hostel/rooms/plan)", "  Reports (/hostel/rooms/reports)", "Mess", "  Reports (/hostel/mess/reports)");
    const actions: Parameters<typeof linkPages>[2] = [];
    linkPages("Open **Rooms → Floor Plan** or **Reports**; **12 beds** are free.", guide, actions);
    expect(actions).toEqual([{ kind: "link", label: "Rooms → Floor Plan", href: "/hostel/rooms/plan" }]);
    expect(findPage("Mess → Reports", pagesOf(guide))).toBe("/hostel/mess/reports");
    expect(findPage("Mess", pagesOf(guide))).toBe("/hostel/mess/reports");
  });

  it("reads the Super Admin and School page lists", () => {
    expect(findPage("Dashboard → Overview", pagesOf(PORTAL_MENU))).toBe("/super-admin/dashboard/overview");
    expect(findPage("Overview → KPI Summary", pagesOf(PORTAL_MENU))).toBe("/super-admin/dashboard/overview?tab=kpi");
    const school = pagesOf(SCHOOL_MENU);
    expect(school.length).toBeGreaterThan(50);
    expect(school.every((p) => p.href.startsWith("/school"))).toBe(true);
  });
});
