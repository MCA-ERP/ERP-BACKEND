import { z } from "zod";
import { supabaseAdmin } from "../../../db/client";
import { check } from "../../lib/db";
import { HttpError } from "../../lib/http-error";
import { profile } from "./custom.service";

/**
 * A school's own public website. The school picks a template, writes its details and publishes; the public address
 * shows the published copy only. Everything is plain text: no markup, and the one link must be https.
 */
export const TEMPLATES = ["classic", "modern", "bright"] as const;
const text = (max: number) => z.string().trim().max(max);
export const contentSchema = z.object({
  heading: text(100).min(1, "Give your website a heading."),
  tagline: text(160),
  about: text(2000),
  highlights: z.array(z.object({ title: text(60), text: text(300) }).strict()).max(6),
  admissions: text(1000),
  phone: text(30),
  email: z.union([z.literal(""), text(120).email("Check the email address.")]),
  address: text(300),
  map_link: z.union([z.literal(""), text(500).url("Check the map link.").startsWith("https://", "The map link must start with https://")]),
}).strict();
export type Content = z.infer<typeof contentSchema>;

const saveSchema = z.object({
  slug: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/, "Use 3 to 40 letters, numbers or hyphens for the address."),
  template: z.enum(TEMPLATES),
  content: contentSchema,
}).strict();

interface Row { institution_id: string; slug: string; template: (typeof TEMPLATES)[number]; draft: Content; published: { template: string; content: Content } | null; published_at: string | null }
const COLS = "institution_id, slug, template, draft, published, published_at";
/** A school that is switched off, suspended or lapsed has no public website. */
const LIVE = ["Active", "Trial", "Overdue"];

const rowOf = async (inst: string) => check(await supabaseAdmin.from("school_websites").select(COLS).eq("institution_id", inst).maybeSingle()) as Row | null;
const slugFrom = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
};

type Profile = Record<"name" | "address" | "city" | "state" | "pin_code" | "email" | "phone" | "map_link", string> & { logo: string | null };

export async function get(inst: string) {
  const [row, p] = await Promise.all([rowOf(inst), profile(inst) as unknown as Promise<Profile>]);
  const start: Content = {
    heading: p.name.slice(0, 100), tagline: "", about: "", highlights: [], admissions: "",
    phone: p.phone ?? "", email: p.email ?? "", address: [p.address, p.city, p.state, p.pin_code].filter(Boolean).join(", ").slice(0, 300),
    map_link: p.map_link?.startsWith("https://") ? p.map_link : "",
  };
  const slug = slugFrom(p.name);
  return {
    school: { name: p.name, logo: p.logo },
    site: {
      saved: !!row,
      slug: row?.slug ?? (slug.length >= 3 ? slug : "my-school"),
      template: row?.template ?? "classic",
      content: row?.draft ?? start,
      published_at: row?.published ? row.published_at : null,
      unpublished_changes: !!row?.published && !same(row.published, { template: row.template, content: row.draft }),
    },
  };
}

export async function save(inst: string, input: unknown, by?: string) {
  const i = saveSchema.parse(input);
  const taken = check(await supabaseAdmin.from("school_websites").select("institution_id").eq("slug", i.slug).maybeSingle()) as { institution_id: string } | null;
  if (taken && taken.institution_id !== inst) throw new HttpError(409, "That web address is already taken. Choose another.");
  check(await supabaseAdmin.from("school_websites").upsert({ institution_id: inst, slug: i.slug, template: i.template, draft: i.content, updated_by: by ?? null, updated_at: new Date().toISOString() }, { onConflict: "institution_id" }).select("slug"));
  return { ok: true };
}

export async function publish(inst: string) {
  const row = await rowOf(inst);
  if (!row) throw new HttpError(400, "Save your website first.");
  check(await supabaseAdmin.from("school_websites").update({ published: { template: row.template, content: contentSchema.parse(row.draft) }, published_at: new Date().toISOString() }).eq("institution_id", inst).select("slug"));
  return { ok: true };
}

export async function unpublish(inst: string) {
  check(await supabaseAdmin.from("school_websites").update({ published: null, published_at: null }).eq("institution_id", inst).select("slug"));
  return { ok: true };
}

/** What anyone on the internet may see: the published copy, the school's name and its logo. */
export async function publicSite(slug: string) {
  const missing = new HttpError(404, "There is no website at this address.");
  if (!/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(slug)) throw missing;
  const row = check(await supabaseAdmin.from("school_websites").select(COLS).eq("slug", slug).maybeSingle()) as Row | null;
  if (!row?.published) throw missing;
  const school = check(await supabaseAdmin.from("institutions").select("status").eq("id", row.institution_id).is("deleted_at", null).maybeSingle()) as { status: string } | null;
  if (!school || !LIVE.includes(school.status)) throw missing;
  const p = (await profile(row.institution_id)) as unknown as Profile;
  return { school: { name: p.name, logo: p.logo }, template: row.published.template, content: row.published.content };
}
