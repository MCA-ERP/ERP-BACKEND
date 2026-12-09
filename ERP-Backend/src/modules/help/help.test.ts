import { beforeEach, describe, expect, it, vi } from "vitest";

const asked: { table: string; filters: string[] }[] = [];
let columnMissing = false;
let rows: unknown[] = [];

vi.mock("../../../db/client", () => {
  const query = (table: string) => {
    const log = { table, filters: [] as string[] };
    asked.push(log);
    const q: Record<string, unknown> = {};
    for (const name of ["select", "order", "limit", "or", "single", "maybeSingle", "insert", "update"]) q[name] = () => q;
    for (const name of ["eq", "is", "in", "contains"]) q[name] = (column: string, value: unknown) => (log.filters.push(`${name}:${column}=${JSON.stringify(value)}`), q);
    q.then = (done: (v: unknown) => unknown) =>
      Promise.resolve(
        columnMissing && log.filters.some((f) => f.startsWith("contains:audience"))
          ? { data: null, error: { code: "42703", message: "column kb_items.audience does not exist" } }
          : { data: rows, error: null }
      ).then(done);
    return q;
  };
  return { supabaseAdmin: { from: query } };
});

import { audienceOf, listKbFor, mustBeFor } from "../admin/support-mgmt.service";
import { getOwnTicket, listOwnTickets } from "../admin/support.service";
import { groupMayCall } from "../../lib/group-role";

beforeEach(() => {
  asked.length = 0;
  columnMissing = false;
  rows = [{ id: "1" }];
});

describe("who reads which help", () => {
  it("is decided by the signed-in role", () => {
    expect(audienceOf("InstitutionAdmin")).toBe("school_admin");
    expect(audienceOf("Teacher")).toBe("staff");
    expect(audienceOf("Principal")).toBe("staff");
    expect(audienceOf("Parent")).toBe("parent");
    expect(audienceOf("Applicant")).toBe("applicant");
    expect(audienceOf("GroupManagement")).toBe("management");
    expect(audienceOf("Student")).toBeNull();
    expect(audienceOf(undefined)).toBeNull();
  });

  it("asks only for published articles of that audience", async () => {
    await listKbFor("parent", {});
    expect(asked[0].filters).toEqual(['eq:status="published"', 'contains:audience=["parent"]']);
    expect(await listKbFor(null, {})).toEqual([]);
  });

  it("before the database update, shows the old articles to school administrators only", async () => {
    columnMissing = true;
    expect(await listKbFor("school_admin", {})).toHaveLength(1);
    expect(await listKbFor("parent", {})).toEqual([]);
    await expect(mustBeFor("school_admin", "1")).resolves.toBeUndefined();
    await expect(mustBeFor("staff", "1")).rejects.toMatchObject({ status: 404 });
  });

  it("refuses an article written for someone else", async () => {
    rows = null as never;
    await expect(mustBeFor("parent", "1")).rejects.toMatchObject({ status: 404 });
  });
});

describe("an education group's tickets", () => {
  it("are read only by the person who raised them, and never a school's", async () => {
    await listOwnTickets("me");
    expect(asked[0].filters).toEqual(["is:institution_id=null", 'eq:raised_by="me"']);
    rows = null as never;
    await expect(getOwnTicket("me", "someone-elses")).rejects.toMatchObject({ status: 404 });
  });

  it("opens the Help Centre to a management login, and still nothing of a school", () => {
    expect(groupMayCall("/api/v1/help/articles?type=faq")).toBe(true);
    expect(groupMayCall("/api/v1/school/support/tickets")).toBe(false);
    expect(groupMayCall("/api/v1/helpdesk")).toBe(false);
  });
});
