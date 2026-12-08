import express from "express";
import type { AddressInfo } from "net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loginLimiter } from "./security";

let url = "";
let close = () => {};

beforeAll(async () => {
  const app = express();
  app.set("trust proxy", 1);
  app.use("/login", loginLimiter);
  app.get("/login", (req, res) => {
    if (req.query.as === "code") res.locals.codeSent = true;
    res.status(req.query.as === "wrong" ? 401 : 200).json({});
  });
  const server = app.listen(0);
  await new Promise<void>((ready) => server.once("listening", () => ready()));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/login`;
  close = () => void server.close();
});
afterAll(() => close());

/** One attempt from a network address, saying how it ends. */
const attempt = async (address: string, as: "right" | "wrong" | "code") => (await fetch(`${url}?as=${as}`, { headers: { "x-forwarded-for": address } })).status;
const many = async (times: number, address: string, as: "right" | "wrong" | "code") => {
  const seen: number[] = [];
  for (let i = 0; i < times; i++) seen.push(await attempt(address, as));
  return seen;
};

describe("sign-in limit for one address", () => {
  it("lets a whole school sign in from one address", async () => {
    expect(new Set(await many(80, "203.0.113.1", "right"))).toEqual(new Set([200]));
  });

  it("still stops after 30 wrong passwords", async () => {
    expect(new Set(await many(30, "203.0.113.2", "wrong"))).toEqual(new Set([401]));
    expect(await attempt("203.0.113.2", "wrong")).toBe(429);
    expect(await attempt("203.0.113.2", "right")).toBe(429);
  });

  it("counts requests that send a one-time code", async () => {
    await many(30, "203.0.113.3", "code");
    expect(await attempt("203.0.113.3", "code")).toBe(429);
  });
});
