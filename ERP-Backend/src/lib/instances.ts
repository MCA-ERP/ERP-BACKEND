/** How the API is spread out: processes on this server, and servers behind the load balancer. */
const whole = (value: string | undefined, fallback: number, max: number) => {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, max) : fallback;
};

/** Worker processes this server starts (WEB_CONCURRENCY, default 1). */
export const workerCount = () => whole(process.env.WEB_CONCURRENCY, 1, 64);

/** Servers running the API (API_REPLICAS, default 1). */
export const replicaCount = () => whole(process.env.API_REPLICAS, 1, 100);

/** Every API process there is. */
export const instanceCount = () => workerCount() * replicaCount();
