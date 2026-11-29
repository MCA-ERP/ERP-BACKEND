import { afterEach, describe, expect, it } from "vitest";
import net, { type AddressInfo } from "node:net";
import type { Options } from "express-rate-limit";
import { encodeCommand, parseReply, Redis } from "./redis";
import { createCounter, SharedStore } from "./shared-state";
import { TtlCache } from "./ttl-cache";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const c of cleanup.splice(0)) c(); });

/** Just enough of a Redis server to count with. */
async function fakeRedis(password = "") {
  const counts = new Map<string, number>();
  const seen: string[][] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (let r = parseReply(buffer); r; r = parseReply(buffer)) {
        buffer = buffer.subarray(r.next);
        const args = r.value as string[];
        seen.push(args);
        if (args[0] === "AUTH") socket.write(args.at(-1) === password ? "+OK\r\n" : "-ERR wrong password\r\n");
        else if (args[0] === "EVAL" && args[1].includes("INCR")) {
          const n = (counts.get(args[3]) ?? 0) + 1;
          counts.set(args[3], n);
          socket.write(`*2\r\n:${n}\r\n:60000\r\n`);
        } else socket.write(":0\r\n");
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const stop = () => { for (const s of sockets) s.destroy(); server.close(); };
  cleanup.push(stop);
  return { url: `redis://:${password}@127.0.0.1:${(server.address() as AddressInfo).port}`, seen, stop };
}

const store = (name: string, client: () => Redis | null, instances = 1) => {
  const s = new SharedStore(name, client, () => instances, () => null);
  s.init({ windowMs: 60_000 } as Options);
  cleanup.push(() => s.shutdown());
  return s;
};
const client = (url: string) => {
  const r = new Redis(url);
  cleanup.push(() => r.close());
  return r;
};

describe("redis protocol", () => {
  it("encodes commands by byte length", () => {
    expect(encodeCommand(["SET", "k", "₹"])).toBe("*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$3\r\n₹\r\n");
  });
  it("waits for a whole reply", () => {
    const whole = Buffer.from("*2\r\n:3\r\n$2\r\nok\r\n");
    for (let i = 1; i < whole.length; i++) expect(parseReply(whole.subarray(0, i))).toBeNull();
    expect(parseReply(whole)).toEqual({ value: [3, "ok"], next: whole.length });
  });
});

describe("shared rate-limit counts", () => {
  it("counts one total across instances", async () => {
    const server = await fakeRedis("secret");
    const a = store("t", () => ra, 2), ra = client(server.url);
    const rb = client(server.url), b = store("t", () => rb, 2);
    expect((await a.increment("u1")).totalHits).toBe(1);
    expect((await b.increment("u1")).totalHits).toBe(2);
    expect(server.seen[0]).toEqual(["AUTH", "secret"]);
    expect(server.seen.at(-1)).toContain("erp:rl:t:u1");
  });

  it("keeps limiting, more strictly, when Redis cannot be reached", async () => {
    const server = await fakeRedis();
    const r = client(server.url);
    const s = store("t", () => r, 4);
    server.stop();
    expect((await s.increment("u1")).totalHits).toBe(4);
    expect((await s.increment("u1")).totalHits).toBe(8);
  });

  it("without Redis, weighs each hit by the number of instances", async () => {
    const s = store("t", () => null, 3);
    expect((await s.increment("u1")).totalHits).toBe(3);
  });
});

describe("TtlCache", () => {
  it("does not keep a value dropped while it was loading", async () => {
    const cache = new TtlCache<number>();
    let release!: (v: number) => void;
    const slow = cache.get("k", () => new Promise<number>((r) => (release = r)), () => 1000);
    cache.delete("k");
    release(1);
    expect(await slow).toBe(1);
    expect(await cache.get("k", async () => 2, () => 1000)).toBe(2);
  });
  it("keeps other keys' loads when one is dropped", async () => {
    const cache = new TtlCache<number>();
    const other = cache.get("b", async () => 1, () => 1000);
    cache.delete("a");
    await other;
    expect(cache.has("b")).toBe(true);
  });
  it("stays within its size", async () => {
    const cache = new TtlCache<number>(10);
    for (let i = 0; i < 25; i++) await cache.get(String(i), async () => i, () => 1000);
    expect(cache.has("24")).toBe(true);
    expect(cache.has("0")).toBe(false);
  });
});

describe("counting for the workers of one server", () => {
  it("keeps one total that expires with its window", () => {
    let now = 1_000;
    const tally = createCounter(() => now);
    const hit = () => tally({ type: "erp:count", id: 1, op: "hit", key: "u1", windowMs: 100 }).hits;
    expect([hit(), hit()]).toEqual([1, 2]);
    now += 101;
    expect(hit()).toBe(1);
  });
  it("weighs a hit by the servers only, and by every process when nobody answers", async () => {
    const tally = createCounter();
    const asking = new SharedStore("t", () => null, () => 8, () => async (op, key, windowMs) => tally({ type: "erp:count", id: 1, op, key, windowMs }), () => 2);
    const silent = new SharedStore("t", () => null, () => 8, () => async () => { throw new Error("gone"); }, () => 2);
    for (const s of [asking, silent]) {
      s.init({ windowMs: 60_000 } as Options);
      cleanup.push(() => s.shutdown());
    }
    expect((await asking.increment("u1")).totalHits).toBe(2);
    expect((await silent.increment("u1")).totalHits).toBe(8);
  });
});
