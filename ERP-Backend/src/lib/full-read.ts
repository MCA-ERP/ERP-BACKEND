/**
 * Makes database reads complete for large schools. It sits under the Supabase client, so no query has to change.
 *
 * 1. Supabase answers with at most DB_MAX_ROWS rows (1000) and says nothing about the rest. A read that asked for
 *    more, or set no limit and got a full answer, is read page by page.
 * 2. A long `.in()` list does not fit in a web address (a few hundred ids fail). It is sent in parts.
 *
 * Only reads of tables and views are touched. Writes and database functions pass through as they are.
 */

const maxRows = () => Number(process.env.DB_MAX_ROWS) || 1000;
/** More than this in one read is refused rather than cut short: such a list has to be paged on screen. */
const ceiling = () => Number(process.env.DB_READ_CEILING) || 200_000;
const LONG_ADDRESS = 8000;
const IDS_PER_PART = 150;
const AT_ONCE = 4;

type Row = Record<string, unknown>;
type Inner = typeof fetch;

/** Primary keys by table, as the database describes itself. Pages need a fixed order or rows repeat and go missing. */
const keyCache = new Map<string, Promise<Map<string, string[]>>>();

export const forgetTableKeys = () => keyCache.clear();

function tableKeys(inner: Inner, base: string, headers: Headers): Promise<Map<string, string[]>> {
  let known = keyCache.get(base);
  if (!known) {
    known = (async () => {
      const ask = new Headers(headers);
      for (const name of ["prefer", "accept-profile", "accept"]) ask.delete(name);
      const res = await inner(`${base}/`, { headers: ask });
      if (!res.ok) throw new Error(`table list: ${res.status}`);
      const spec = (await res.json()) as { definitions?: Record<string, { properties?: Record<string, { description?: string }> }> };
      return new Map(Object.entries(spec.definitions ?? {}).map(([table, d]) => [table, Object.entries(d.properties ?? {}).filter(([, p]) => p.description?.includes("<pk/>")).map(([column]) => column)]));
    })();
    keyCache.set(base, known);
    // try again next time rather than remembering a failure
    known.catch(() => keyCache.delete(base));
  }
  return known;
}

/** The order the query asked for, followed by the primary key to settle ties. */
function stableOrder(order: string | null, keys: string[]): string | null {
  const asked = order ? order.split(",") : [];
  const named = new Set(asked.map((part) => part.split(".")[0]));
  const all = [...asked, ...keys.filter((k) => !named.has(k)).map((k) => `${k}.asc`)];
  return all.length ? all.join(",") : null;
}

/** "0-999/*" or "0-999/1234" */
function range(res: Response): { rows: number; total: string } {
  const m = res.headers.get("content-range")?.match(/^(?:(\d+)-(\d+)|\*)\/(\d+|\*)$/);
  return { rows: m?.[1] !== undefined ? Number(m[2]) - Number(m[1]) + 1 : 0, total: m?.[3] ?? "*" };
}

function answer(rows: Row[] | null, offset: number, total: string): Response {
  const span = rows?.length ? `${offset}-${offset + rows.length - 1}` : "*";
  return new Response(rows ? JSON.stringify(rows) : null, { status: 200, headers: { "content-type": "application/json; charset=utf-8", "content-range": `${span}/${total}` } });
}

const tooMany = () =>
  new Response(JSON.stringify({ code: "TOO_MANY_ROWS", message: "This list is too large to load at once. Narrow it by class, section or date.", details: null, hint: null }), { status: 400, headers: { "content-type": "application/json; charset=utf-8" } });

/** Reads one address completely, however many pages it takes. */
async function readAll(inner: Inner, url: URL, init: RequestInit, headers: Headers): Promise<Response> {
  const page = maxRows();
  const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : null;
  const offset = Number(url.searchParams.get("offset") ?? 0);
  if (limit !== null && !(limit > page)) return inner(url.toString(), init);

  // with no limit, most reads are small: send it as it is and look further only when the answer came back full
  if (limit === null) {
    const first = await inner(url.toString(), init);
    if (!first.ok || range(first).rows < page) return first;
    await first.arrayBuffer();
  }

  const table = url.pathname.split("/").pop()!;
  const base = `${url.origin}${url.pathname.slice(0, -(table.length + 1))}`;
  const keys = await tableKeys(inner, base, headers).then(
    (all) => all.get(table) ?? [],
    (err) => {
      console.error("Primary keys not read; pages are ordered only as the query asked:", err instanceof Error ? err.message : err);
      return [] as string[];
    }
  );
  const order = stableOrder(url.searchParams.get("order"), keys);
  const want = Math.min(limit ?? Infinity, ceiling() + 1);

  // the row count, when asked for, comes with the first page; later pages must not ask (a page past the end then errors)
  const quiet = new Headers(headers);
  const prefer = (headers.get("prefer") ?? "").split(",").filter((p) => p && !p.trim().startsWith("count=")).join(",");
  if (prefer) quiet.set("prefer", prefer);
  else quiet.delete("prefer");

  const one = async (skip: number, withCount: boolean) => {
    const next = new URL(url);
    next.searchParams.set("offset", String(offset + skip));
    next.searchParams.set("limit", String(Math.min(page, want - skip)));
    if (order) next.searchParams.set("order", order);
    const res = await inner(next.toString(), { ...init, headers: withCount ? headers : quiet });
    return res.ok ? { res, rows: (await res.json()) as Row[] } : { res, rows: null };
  };

  const head = await one(0, true);
  if (!head.rows) return head.res;
  const { total } = range(head.res);
  const rows = head.rows;
  let more = rows.length === Math.min(page, want);
  while (more && rows.length < want) {
    const skips: number[] = [];
    for (let i = 0, skip = rows.length; i < AT_ONCE && skip < want; i++, skip += page) skips.push(skip);
    const parts = await Promise.all(skips.map((skip) => one(skip, false)));
    for (const [i, part] of parts.entries()) {
      if (!part.rows) return part.res;
      rows.push(...part.rows);
      if (part.rows.length < Math.min(page, want - skips[i])) {
        more = false;
        break;
      }
    }
  }
  return rows.length > ceiling() ? tooMany() : answer(rows, offset, total);
}

/** The values inside in.(a,b,"c,d"), each as it was written. */
function listValues(filter: string): string[] {
  return filter.slice(4, -1).match(/"(?:[^"\\]|\\.)*"|[^,]+/g) ?? [];
}

/** Sorts rows put together from several parts the way the query asked, where the columns are in the rows. */
function sortRows(rows: Row[], order: string | null): void {
  const by = (order?.split(",") ?? []).map((part) => {
    const [column, ...flags] = part.split(".");
    const down = flags.includes("desc");
    // Postgres puts empty values last when ascending and first when descending
    return { column, down, nullsFirst: flags.includes("nullsfirst") || (down && !flags.includes("nullslast")) };
  });
  if (!by.length) return;
  rows.sort((a, b) => {
    for (const { column, down, nullsFirst } of by) {
      const x = a[column], y = b[column];
      if (x === y || x === undefined || y === undefined) continue;
      if (x === null || y === null) return (x === null) === nullsFirst ? -1 : 1;
      const d = typeof x === "string" && typeof y === "string" ? x.localeCompare(y) : x < y ? -1 : 1;
      return down ? -d : d;
    }
    return 0;
  });
}

async function read(inner: Inner, method: string, url: URL, init: RequestInit, headers: Headers): Promise<Response> {
  const send = () => (method === "GET" ? readAll(inner, url, init, headers) : inner(url.toString(), init));
  if (url.toString().length <= LONG_ADDRESS) return send();

  // the longest plain in.() filter is the one to cut up (never not.in, which would change the meaning)
  const longest = [...url.searchParams].filter(([key, value]) => key !== "or" && key !== "and" && value.startsWith("in.(")).sort((a, b) => b[1].length - a[1].length)[0];
  if (!longest) return send();
  const [column, filter] = longest;
  const values = [...new Set(listValues(filter))];
  if (values.length <= IDS_PER_PART) return send();

  const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : null;
  const offset = Number(url.searchParams.get("offset") ?? 0);
  const parts: URL[] = [];
  for (let i = 0; i < values.length; i += IDS_PER_PART) {
    const part = new URL(url);
    part.searchParams.set(column, `in.(${values.slice(i, i + IDS_PER_PART).join(",")})`);
    part.searchParams.delete("offset");
    // any part could hold all the rows that were asked for
    if (limit !== null) part.searchParams.set("limit", String(offset + limit));
    parts.push(part);
  }

  const rows: Row[] = [];
  let total = 0;
  let counted = true;
  for (let i = 0; i < parts.length; i += AT_ONCE) {
    const done = await Promise.all(parts.slice(i, i + AT_ONCE).map((part) => read(inner, method, part, init, headers)));
    for (const res of done) {
      if (!res.ok) return res;
      const t = range(res).total;
      if (t === "*") counted = false;
      else total += Number(t);
      if (method === "GET") rows.push(...((await res.json()) as Row[]));
    }
    if (rows.length > ceiling()) return tooMany();
  }
  if (method !== "GET") return answer(null, 0, counted ? String(total) : "*");
  sortRows(rows, url.searchParams.get("order"));
  return answer(limit === null && !offset ? rows : rows.slice(offset, limit === null ? undefined : offset + limit), offset, counted ? String(total) : "*");
}

export function fullReadFetch(inner: Inner = (...a) => fetch(...a)): Inner {
  return async (input, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    if ((method !== "GET" && method !== "HEAD") || (typeof input !== "string" && !(input instanceof URL))) return inner(input, init);
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    // a single row, a CSV file and a database function are left alone
    if (!/\/rest\/v1\/[^/]+$/.test(url.pathname) || /vnd\.pgrst|text\/csv/.test(headers.get("accept") ?? "")) return inner(input, init);
    return read(inner, method, url, init ?? {}, headers);
  };
}
