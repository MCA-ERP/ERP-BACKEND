import { beforeEach, describe, expect, it } from "vitest";
import { createClient } from "@supabase/supabase-js";
import WebSocket from "ws";
import { forgetTableKeys, fullReadFetch } from "./full-read";

type Row = { id: string; school: string; name: string; n: number };
const key = (i: number) => `id-${String(i).padStart(6, "0")}`;

/** A stand-in for Supabase that behaves like it in the two ways that matter: 1000 rows at most, and short addresses. */
function database(size: number) {
  const rows: Row[] = Array.from({ length: size }, (_, i) => ({ id: key(i), school: i % 2 ? "b" : "a", name: `S${i % 50}`, n: i }));
  const seen: { url: URL; method: string; prefer: string }[] = [];
  const inner: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const method = init?.method ?? "GET";
    const prefer = headers.get("prefer") ?? "";
    seen.push({ url, method, prefer });
    if (String(input).length > 12_000) return new Response(JSON.stringify({ message: "URI too long" }), { status: 414 });
    if (url.pathname === "/rest/v1/") return Response.json({ definitions: { students: { properties: { id: { description: "Note:\nThis is a Primary Key.<pk/>" }, name: {} } } } });

    let found = rows.slice();
    for (const [column, value] of url.searchParams) {
      if (["select", "order", "limit", "offset"].includes(column)) continue;
      const field = column as keyof Row;
      if (value.startsWith("eq.")) found = found.filter((r) => String(r[field]) === value.slice(3));
      else if (value.startsWith("in.(")) {
        const set = new Set(value.slice(4, -1).split(","));
        found = found.filter((r) => set.has(String(r[field])));
      }
    }
    const order = url.searchParams.get("order")?.split(",").map((p) => p.split(".")) ?? [];
    found.sort((a, b) => {
      for (const [column, direction] of order) {
        const x = a[column as keyof Row], y = b[column as keyof Row];
        if (x !== y) return (x < y ? -1 : 1) * (direction === "desc" ? -1 : 1);
      }
      return 0;
    });
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const limit = Math.min(Number(url.searchParams.get("limit") ?? 1000), 1000);
    const page = found.slice(offset, offset + limit);
    const span = page.length ? `${offset}-${offset + page.length - 1}` : "*";
    const total = prefer.includes("count=") ? String(found.length) : "*";
    return new Response(method === "HEAD" ? null : JSON.stringify(page), { status: 200, headers: { "content-type": "application/json", "content-range": `${span}/${total}` } });
  };
  const client = createClient("http://db.test", "key", { auth: { persistSession: false }, global: { fetch: fullReadFetch(inner) }, realtime: { transport: WebSocket as never } });
  return { client, seen, rows };
}

const ids = (rows: { id: string }[] | null) => (rows ?? []).map((r) => r.id);

describe("complete reads for large schools", () => {
  beforeEach(() => forgetTableKeys());

  it("returns every row when the query asks for more than the database gives at once", async () => {
    const { client } = database(10_500);
    const { data, error } = await client.from("students").select("id").limit(20_000);
    expect(error).toBeNull();
    expect(data).toHaveLength(10_500);
    expect(new Set(ids(data)).size).toBe(10_500);
  });

  it("returns every row when the query sets no limit", async () => {
    const { client } = database(2600);
    const { data } = await client.from("students").select("id");
    expect(data).toHaveLength(2600);
  });

  it("stops at the limit the query set", async () => {
    const { client } = database(9000);
    expect((await client.from("students").select("id").limit(2500)).data).toHaveLength(2500);
    expect((await client.from("students").select("id").range(100, 3099)).data?.[0].id).toBe(key(100));
    expect((await client.from("students").select("id").range(8000, 11_000)).data).toHaveLength(1000);
  });

  it("leaves small reads and short pages as one request", async () => {
    const { client, seen } = database(5000);
    await client.from("students").select("id").limit(20);
    await client.from("students").select("id").range(0, 999);
    await client.from("students").select("id").eq("id", key(3));
    expect(seen).toHaveLength(3);
  });

  it("keeps the order asked for and settles ties with the primary key", async () => {
    const { client, seen } = database(3200);
    const { data } = await client.from("students").select("id, name").order("name").limit(5000);
    expect(data).toHaveLength(3200);
    expect(new Set(ids(data)).size).toBe(3200);
    expect(seen.at(-1)!.url.searchParams.get("order")).toBe("name.asc,id.asc");
  });

  it("keeps the exact count, and asks for it only once", async () => {
    const { client, seen } = database(2400);
    const { data, count } = await client.from("students").select("id", { count: "exact" }).limit(5000);
    expect(data).toHaveLength(2400);
    expect(count).toBe(2400);
    expect(seen.filter((r) => r.url.pathname.endsWith("/students") && r.prefer.includes("count="))).toHaveLength(1);
  });

  it("sends a long id list in parts and puts the answer back together", async () => {
    const { client, seen } = database(6000);
    const wanted = Array.from({ length: 3000 }, (_, i) => key(i * 2));
    const { data, error } = await client.from("students").select("id, n").eq("school", "a").in("id", wanted).order("n", { ascending: false });
    expect(error).toBeNull();
    expect(data).toHaveLength(3000);
    expect(data![0].n).toBe(5998);
    expect(data!.at(-1)!.n).toBe(0);
    expect(seen.every((r) => r.url.toString().length <= 12_000)).toBe(true);
    // the other filter goes with every part, so one school never reads another's rows
    expect(seen.every((r) => r.url.searchParams.get("school") === "eq.a")).toBe(true);
  });

  it("applies limit, offset and count to the whole list, not to each part", async () => {
    const { client } = database(3000);
    const wanted = Array.from({ length: 900 }, (_, i) => key(i));
    const top = await client.from("students").select("id, n", { count: "exact" }).in("id", wanted).order("n", { ascending: false }).limit(5);
    expect(top.data?.map((r) => r.n)).toEqual([899, 898, 897, 896, 895]);
    expect(top.count).toBe(900);
    const head = await client.from("students").select("id", { count: "exact", head: true }).in("id", wanted);
    expect(head.count).toBe(900);
  });

  it("refuses a list that is too large instead of cutting it short", async () => {
    process.env.DB_READ_CEILING = "3000";
    try {
      const { client } = database(4000);
      const { data, error } = await client.from("students").select("id").limit(100_000);
      expect(data).toBeNull();
      expect(error?.code).toBe("TOO_MANY_ROWS");
    } finally {
      delete process.env.DB_READ_CEILING;
    }
  });

  it("does not touch single rows, writes or database functions", async () => {
    const { client, seen } = database(10);
    await client.from("students").select("id").eq("id", key(1)).single();
    await client.from("students").update({ name: "x" }).eq("id", key(1));
    await client.rpc("anything", {}, { get: true });
    expect(seen.map((r) => r.method)).toEqual(["GET", "PATCH", "GET"]);
  });
});
