/**
 * What several API processes have to agree on: rate-limit counts and "forget your cache" messages.
 *
 * With REDIS_URL set, counts are kept in Redis (one limit for all instances) and cache messages are published there.
 * Without it, or while Redis is unreachable, the workers of one server count together through the process that started
 * them, and every hit weighs as many as there are servers, so together they never allow more than the limit. Cache
 * messages between workers travel the same way. A process that can ask neither counts alone and weighs each hit by the
 * number of processes.
 */
import cluster from "node:cluster";
import { randomUUID } from "node:crypto";
import { MemoryStore, type ClientRateLimitInfo, type Options, type Store } from "express-rate-limit";
import { addTransport, invalidateLocal, type Topic } from "./cache-bus";
import { instanceCount, replicaCount, workerCount } from "./instances";
import { Redis } from "./redis";

const CHANNEL = "erp:cache";
/** Marks a cache message between processes. */
export const BUS_MESSAGE = "erp:cache";
const me = randomUUID();

let commands: Redis | null = null;
const redis = (): Redis | null => {
  const url = process.env.REDIS_URL;
  if (!url) return null;
  return (commands ??= new Redis(url));
};

let lastWarning = 0;
/** Redis is left alone until then after it has failed. */
let redisRetryAt = 0;
const warn = (err: unknown) => {
  if (Date.now() - lastWarning < 60_000) return;
  lastWarning = Date.now();
  console.error("Shared rate-limit count unavailable, counting locally:", err instanceof Error ? err.message : err);
};

// counts a hit and starts the window on the first one, in one step
const HIT = "local n = redis.call('INCR', KEYS[1]) local t = redis.call('PTTL', KEYS[1]) if t < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) t = tonumber(ARGV[1]) end return {n, t}";
const UNHIT = "if redis.call('EXISTS', KEYS[1]) == 1 then redis.call('DECR', KEYS[1]) end return 0";

// ── counting in the process that started the workers ─────────
const COUNT_MESSAGE = "erp:count";
interface CountRequest { type: typeof COUNT_MESSAGE; id: number; op: "hit" | "unhit" | "reset"; key: string; windowMs: number }
interface CountReply { type: typeof COUNT_MESSAGE; id: number; hits: number; resetAt: number }

/** The counts the first process keeps for its workers. */
export function createCounter(now: () => number = Date.now) {
  const counts = new Map<string, { hits: number; resetAt: number }>();
  let sweepAt = 0;
  return (m: CountRequest): CountReply => {
    const t = now();
    if (t > sweepAt) {
      sweepAt = t + 60_000;
      for (const [k, c] of counts) if (c.resetAt <= t) counts.delete(k);
    }
    let c = counts.get(m.key);
    if (!c || c.resetAt <= t) c = { hits: 0, resetAt: t + m.windowMs };
    if (m.op === "hit") c.hits++;
    else if (m.op === "unhit") c.hits = Math.max(0, c.hits - 1);
    else c.hits = 0;
    counts.set(m.key, c);
    return { type: COUNT_MESSAGE, id: m.id, hits: c.hits, resetAt: c.resetAt };
  };
}
export const isCountMessage = (m: unknown): m is CountRequest => (m as { type?: unknown } | null)?.type === COUNT_MESSAGE;

export type Ask = (op: CountRequest["op"], key: string, windowMs: number) => Promise<{ hits: number; resetAt: number }>;
let asked = 0;
const waiting = new Map<number, (r: CountReply) => void>();
let listening = false;
const askPrimary: Ask = (op, key, windowMs) =>
  new Promise((resolve, reject) => {
    if (!listening) {
      listening = true;
      process.on("message", (m: unknown) => {
        if (isCountMessage(m)) waiting.get(m.id)?.(m as unknown as CountReply);
      });
    }
    const id = ++asked;
    const done = () => { clearTimeout(timer); waiting.delete(id); };
    const timer = setTimeout(() => { done(); reject(new Error("No rate-limit count from the first process.")); }, 500);
    waiting.set(id, (r) => { done(); resolve(r); });
    process.send!({ type: COUNT_MESSAGE, id, op, key, windowMs } satisfies CountRequest);
  });
const primary = (): Ask | null => (cluster.isWorker && process.send ? askPrimary : null);

export class SharedStore implements Store {
  private windowMs = 60_000;
  private readonly memory = new MemoryStore();
  readonly prefix: string;

  constructor(
    name: string,
    private readonly client: () => Redis | null = redis,
    private readonly instances: () => number = instanceCount,
    private readonly workers: () => Ask | null = primary,
    private readonly servers: () => number = replicaCount
  ) {
    this.prefix = `erp:rl:${name}:`;
  }

  init(options: Options): void {
    this.windowMs = options.windowMs;
    this.memory.init(options);
  }

  async increment(key: string): Promise<ClientRateLimitInfo> {
    const r = this.client();
    if (r && Date.now() >= redisRetryAt) {
      try {
        const [hits, ttl] = (await r.command("EVAL", HIT, 1, this.prefix + key, this.windowMs)) as number[];
        return { totalHits: hits, resetTime: new Date(Date.now() + ttl) };
      } catch (err) {
        // an unreachable Redis must not make every request wait for it
        redisRetryAt = Date.now() + 5_000;
        warn(err);
      }
    }
    const ask = this.workers();
    if (ask) {
      try {
        const c = await ask("hit", this.prefix + key, this.windowMs);
        return { totalHits: c.hits * this.servers(), resetTime: new Date(c.resetAt) };
      } catch (err) {
        warn(err);
      }
    }
    const local = await this.memory.increment(key);
    return { totalHits: local.totalHits * this.instances(), resetTime: local.resetTime };
  }

  async decrement(key: string): Promise<void> {
    await this.memory.decrement(key);
    await this.workers()?.("unhit", this.prefix + key, this.windowMs).catch(warn);
    await this.client()?.command("EVAL", UNHIT, 1, this.prefix + key).catch(warn);
  }

  async resetKey(key: string): Promise<void> {
    await this.memory.resetKey(key);
    await this.workers()?.("reset", this.prefix + key, this.windowMs).catch(warn);
    await this.client()?.command("DEL", this.prefix + key).catch(warn);
  }

  shutdown(): void {
    this.memory.shutdown();
  }
}

interface BusMessage { type: typeof BUS_MESSAGE; from: string; topic: Topic; key?: string }

function receive(message: unknown): void {
  const m = message as Partial<BusMessage> | null;
  if (m?.type === BUS_MESSAGE && m.from !== me && m.topic) invalidateLocal(m.topic, m.key);
}

let started = false;
/** Connects this process's caches to the others'. Called once, by each process that serves requests. */
export function startSharedState(): void {
  if (started) return;
  started = true;
  const message = (topic: Topic, key?: string): BusMessage => ({ type: BUS_MESSAGE, from: me, topic, key });
  if (cluster.isWorker && process.send) {
    process.on("message", receive);
    addTransport((topic, key) => { process.send?.(message(topic, key)); });
  }
  const url = process.env.REDIS_URL;
  if (url) {
    new Redis(url, {
      onMessage: {
        channel: CHANNEL,
        handle: (text) => {
          try { receive(JSON.parse(text)); } catch { /* not ours */ }
        },
      },
    });
    addTransport((topic, key) => { redis()?.command("PUBLISH", CHANNEL, JSON.stringify(message(topic, key))).catch(warn); });
  } else if (instanceCount() > workerCount()) {
    console.warn("API_REPLICAS is above 1 but REDIS_URL is not set: each server limits and caches on its own, and a change made on one reaches the others only when their caches expire (up to a minute).");
  }
}
