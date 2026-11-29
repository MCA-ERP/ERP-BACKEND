/**
 * A small in-memory cache for the per-request lookups: entries expire, the size is bounded, and requests that miss
 * at the same moment share one load instead of each asking the database. A load that was already running when its
 * value was dropped never puts the old value back.
 */
type Match<V> = (value: V, key: string) => boolean;

interface Load<V> {
  key: string;
  promise: Promise<V>;
  dropped: boolean;
  vetoes: Match<V>[];
}

export class TtlCache<V> {
  private entries = new Map<string, { until: number; value: V }>();
  /** The load a new caller may join, by key. */
  private joinable = new Map<string, Load<V>>();
  /** Every load still running. */
  private running = new Set<Load<V>>();

  constructor(private readonly max = 50_000) {}

  /**
   * @param ttl how long to keep a loaded value, in milliseconds; 0 or less means do not keep it
   */
  get(key: string, load: () => Promise<V>, ttl: (value: V) => number): Promise<V> {
    const hit = this.entries.get(key);
    if (hit && Date.now() < hit.until) return Promise.resolve(hit.value);
    const shared = this.joinable.get(key);
    if (shared) return shared.promise;

    const record = { key, dropped: false, vetoes: [] } as unknown as Load<V>;
    const started = Date.now();
    const finished = () => {
      this.running.delete(record);
      if (this.joinable.get(key) === record) this.joinable.delete(key);
    };
    this.running.add(record);
    this.joinable.set(key, record);
    record.promise = load().then(
      (value) => {
        finished();
        const ms = ttl(value);
        // the age counts from when the value was asked for
        if (ms > 0 && !record.dropped && !record.vetoes.some((m) => m(value, key))) this.set(key, value, started + ms);
        return value;
      },
      (err) => {
        finished();
        throw err;
      }
    );
    return record.promise;
  }

  private set(key: string, value: V, until: number): void {
    this.entries.delete(key);
    this.entries.set(key, { until, value });
    if (this.entries.size > this.max) {
      // oldest first
      for (const k of this.entries.keys()) {
        this.entries.delete(k);
        if (this.entries.size <= this.max * 0.9) break;
      }
    }
  }

  /** Whether a usable value is already held (nothing is loaded). */
  has(key: string): boolean {
    const hit = this.entries.get(key);
    return !!hit && Date.now() < hit.until;
  }

  delete(key: string): void {
    this.entries.delete(key);
    this.joinable.delete(key);
    for (const r of this.running) if (r.key === key) r.dropped = true;
  }

  /** Stops loads now running from keeping a matching value (it is not known until they finish). */
  veto(match: Match<V>): void {
    for (const r of this.running) r.vetoes.push(match);
    // later callers load afresh
    this.joinable.clear();
  }

  deleteWhere(match: Match<V>): void {
    for (const [k, e] of this.entries) if (match(e.value, k)) this.entries.delete(k);
    this.veto(match);
  }

  clear(): void {
    this.entries.clear();
    this.joinable.clear();
    for (const r of this.running) r.dropped = true;
  }
}
