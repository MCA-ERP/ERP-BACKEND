import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ sites: [] as Record<string, unknown>[], school: { status: "Active" } as { status: string } | null }));
vi.mock("../../../db/client", () => ({
  supabaseAdmin: {
    from: (table: string) => ({
      select: () => ({
        eq: (col: string, value: string) => {
          const found = async () => ({ data: table === "institutions" ? db.school : (db.sites.find((s) => s[col] === value) ?? null), error: null });
          return { maybeSingle: found, is: () => ({ maybeSingle: found }) };
        },
      }),
    }),
  },
}));
vi.mock("./custom.service", () => ({ profile: async () => ({ name: "Green Valley School", logo: null, signature: "data:signature", seal: "data:seal", udise_code: "123", address: "", city: "", state: "", pin_code: "", email: "", phone: "", map_link: "" }) }));

import { contentSchema, publicSite, save } from "./website.service";

const content = { heading: "Green Valley", tagline: "", about: "", highlights: [], admissions: "", phone: "", email: "", address: "", map_link: "" };
const site = (published: boolean) => ({ institution_id: "school-1", slug: "green-valley", template: "classic", draft: { ...content, heading: "Draft only" }, published: published ? { template: "classic", content } : null, published_at: null });

describe("a school's public website", () => {
  beforeEach(() => { db.sites = [site(true)]; db.school = { status: "Active" }; });

  it("shows only the published copy, the name and the logo", async () => {
    const out = await publicSite("green-valley");
    expect(out).toEqual({ school: { name: "Green Valley School", logo: null }, template: "classic", content });
    expect(JSON.stringify(out)).not.toMatch(/Draft only|signature|seal|udise|school-1/);
  });

  it("is not there when unpublished, unknown, or the school is switched off", async () => {
    await expect(publicSite("someone-else")).rejects.toMatchObject({ status: 404 });
    await expect(publicSite("../etc")).rejects.toMatchObject({ status: 404 });
    db.school = { status: "Suspended" };
    await expect(publicSite("green-valley")).rejects.toMatchObject({ status: 404 });
    db.school = { status: "Active" }; db.sites = [site(false)];
    await expect(publicSite("green-valley")).rejects.toMatchObject({ status: 404 });
  });

  it("does not let one school take another's address", async () => {
    await expect(save("school-2", { slug: "green-valley", template: "modern", content })).rejects.toMatchObject({ status: 409 });
  });

  it("refuses unsafe links and unknown fields", () => {
    expect(contentSchema.safeParse({ ...content, map_link: "javascript:alert(1)" }).success).toBe(false);
    expect(contentSchema.safeParse({ ...content, map_link: "http://maps.example.com" }).success).toBe(false);
    expect(contentSchema.safeParse({ ...content, script: "x" }).success).toBe(false);
    expect(contentSchema.safeParse(content).success).toBe(true);
  });
});
