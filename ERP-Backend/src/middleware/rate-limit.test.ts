import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";

const h = vi.hoisted(() => {
  process.env.API_USER_LIMIT_PER_MINUTE = "5";
  process.env.API_ANON_LIMIT_PER_MINUTE = "3";
  process.env.API_IP_LIMIT_PER_MINUTE = "40";
  return { asked: 0 };
});
vi.mock("../../db/client", () => ({
  supabaseAdmin: {},
  supabasePublic: {
    auth: {
      getUser: async (token: string) => {
        h.asked++;
        const [, payload, signature] = token.split(".");
        const sub = JSON.parse(Buffer.from(payload, "base64url").toString()).sub;
        return signature === "good" ? { data: { user: { id: sub } }, error: null } : { data: { user: null }, error: { name: "AuthApiError", status: 403 } };
      },
    },
  },
}));

import express from "express";
import { apiLimiter } from "./security";

const token = (sub: string, signature = "good") => `h.${Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 600 })).toString("base64url")}.${signature}`;

let base = "";
let close = () => {};
beforeAll(async () => {
  const app = express();
  app.set("trust proxy", 1);
  app.use("/api", apiLimiter);
  app.get("/api/x", (_req, res) => void res.json({}));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/x`;
  close = () => void server.close();
});
afterAll(() => close());

const call = async (address: string, bearer?: string) => (await fetch(base, { headers: { "x-forwarded-for": address, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) } })).status;
const times = async (count: number, fn: (i: number) => Promise<number>) => {
  const out: number[] = [];
  for (let i = 0; i < count; i++) out.push(await fn(i));
  return out;
};

describe("API rate limits", () => {
  it("limits signed-in people one by one, not by their shared address", async () => {
    for (const person of ["a", "b", "c"]) expect(await times(5, () => call("198.51.100.1", token(person)))).toEqual([200, 200, 200, 200, 200]);
    expect(await call("198.51.100.1", token("a"))).toBe(429);
  });

  it("follows a person to another address", async () => {
    expect(await call("198.51.100.2", token("a"))).toBe(429);
  });

  it("limits callers without a sign-in by address", async () => {
    expect(await times(4, () => call("198.51.100.3"))).toEqual([200, 200, 200, 429]);
    expect(await call("198.51.100.4")).toBe(200);
  });

  it("gives made-up tokens no allowance of their own, and soon stops checking them", async () => {
    const before = h.asked;
    const seen = await times(10, (i) => call("198.51.100.5", token(`fake${i}`, "bad")));
    expect(seen).toEqual([200, 200, 200, 429, 429, 429, 429, 429, 429, 429]);
    expect(h.asked - before).toBe(3);
  });

  it("does not let made-up claims use up someone else's allowance", async () => {
    await times(3, () => call("198.51.100.6", token("victim", "bad")));
    expect(await call("198.51.100.7", token("victim"))).toBe(200);
  });

  it("still caps everything from one address", async () => {
    const seen = await times(45, (i) => call("198.51.100.8", token(`crowd${i}`)));
    expect(seen.filter((s) => s === 200)).toHaveLength(40);
    expect(seen.slice(40)).toEqual([429, 429, 429, 429, 429]);
  });
});
