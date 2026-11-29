/**
 * The few Redis commands the API needs (shared rate-limit counts and cache messages), over Node's own sockets so no
 * extra package is required. Supports redis:// and rediss:// (TLS) with a password and database number.
 */
import net from "node:net";
import tls from "node:tls";

export type Reply = string | number | null | Reply[];

export function encodeCommand(args: (string | number)[]): string {
  return `*${args.length}\r\n` + args.map((a) => `$${Buffer.byteLength(String(a))}\r\n${a}\r\n`).join("");
}

/** Reads one reply starting at `from`; null while it is not complete yet. Error replies come back as Error. */
export function parseReply(buf: Buffer, from = 0): { value: Reply | Error; next: number } | null {
  const end = buf.indexOf("\r\n", from);
  if (end === -1) return null;
  const type = String.fromCharCode(buf[from]);
  const line = buf.toString("utf8", from + 1, end);
  let next = end + 2;
  if (type === "+") return { value: line, next };
  if (type === "-") return { value: new Error(line), next };
  if (type === ":") return { value: Number(line), next };
  if (type === "$") {
    const length = Number(line);
    if (length < 0) return { value: null, next };
    if (buf.length < next + length + 2) return null;
    return { value: buf.toString("utf8", next, next + length), next: next + length + 2 };
  }
  if (type === "*") {
    const count = Number(line);
    if (count < 0) return { value: null, next };
    const items: Reply[] = [];
    for (let i = 0; i < count; i++) {
      const item = parseReply(buf, next);
      if (!item) return null;
      items.push(item.value as Reply);
      next = item.next;
    }
    return { value: items, next };
  }
  throw new Error("Unexpected reply from Redis.");
}

interface Waiting { resolve: (v: Reply) => void; reject: (e: Error) => void }

export interface RedisOptions {
  /** How long one command may take before the connection is dropped. */
  timeoutMs?: number;
  /** Set for a subscriber: receives published messages, and the connection is re-opened whenever it drops. */
  onMessage?: { channel: string; handle: (message: string) => void };
}

export class Redis {
  private socket: net.Socket | null = null;
  private queue: Waiting[] = [];
  private buffer: Buffer = Buffer.alloc(0);
  private closed = false;
  private readonly url: URL;

  constructor(address: string, private readonly options: RedisOptions = {}) {
    this.url = new URL(address);
    if (!["redis:", "rediss:"].includes(this.url.protocol)) throw new Error("REDIS_URL must start with redis:// or rediss://");
    if (options.onMessage) this.connect();
  }

  command(...args: (string | number)[]): Promise<Reply> {
    if (this.closed) return Promise.reject(new Error("Redis connection closed."));
    const socket = this.socket ?? this.connect();
    return this.send(socket, args);
  }

  private send(socket: net.Socket, args: (string | number)[]): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => socket.destroy(new Error("Redis did not answer in time.")), this.options.timeoutMs ?? 500);
      this.queue.push({
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      socket.write(encodeCommand(args));
    });
  }

  private connect(): net.Socket {
    const host = this.url.hostname;
    const port = Number(this.url.port || 6379);
    const socket = this.url.protocol === "rediss:" ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
    socket.setKeepAlive(true, 30_000);
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    let failure = new Error("Redis connection lost.");
    socket.on("data", (chunk) => this.receive(socket, chunk));
    socket.on("error", (e) => { failure = e; });
    socket.on("close", () => {
      if (this.socket !== socket) return;
      this.socket = null;
      for (const w of this.queue.splice(0)) w.reject(failure);
      if (this.options.onMessage && !this.closed) setTimeout(() => { if (!this.socket && !this.closed) this.connect(); }, 2000).unref();
    });

    const password = decodeURIComponent(this.url.password);
    const user = decodeURIComponent(this.url.username);
    const database = this.url.pathname.slice(1);
    const hello: (string | number)[][] = [];
    if (password) hello.push(user ? ["AUTH", user, password] : ["AUTH", password]);
    if (database) hello.push(["SELECT", database]);
    if (this.options.onMessage) hello.push(["SUBSCRIBE", this.options.onMessage.channel]);
    for (const args of hello) this.send(socket, args).catch((e) => console.error("Redis:", e.message));
    return socket;
  }

  private receive(socket: net.Socket, chunk: Buffer): void {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    try {
      let at = 0;
      for (let r = parseReply(this.buffer, at); r; r = parseReply(this.buffer, at)) {
        at = r.next;
        const v = r.value;
        if (this.options.onMessage && Array.isArray(v) && v[0] === "message") {
          this.options.onMessage.handle(String(v[2]));
          continue;
        }
        const waiting = this.queue.shift();
        if (v instanceof Error) waiting?.reject(v);
        else waiting?.resolve(v);
      }
      this.buffer = this.buffer.subarray(at);
    } catch (e) {
      socket.destroy(e as Error);
    }
  }

  close(): void {
    this.closed = true;
    this.socket?.destroy();
  }
}
