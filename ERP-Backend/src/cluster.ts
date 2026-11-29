/**
 * Running more than one API process. With WEB_CONCURRENCY above 1 the first process only starts and watches workers,
 * which share the port; it passes their cache messages on to each other. Background jobs (reminders, scheduled
 * announcements, escalations) run in exactly one worker. See docs/SCALING.md for several servers.
 */
import cluster, { type Worker } from "node:cluster";
import type { Express } from "express";
import { replicaCount } from "./lib/instances";
import { BUS_MESSAGE, createCounter, isCountMessage, startSharedState } from "./lib/shared-state";
import { flushTelemetry } from "./lib/telemetry";

export function runWorkers(count: number): void {
  const background = new Map<number, boolean>();
  let stopping = false;
  let exits: number[] = [];
  const tally = createCounter();
  // spread connections evenly (not the default on Windows)
  cluster.schedulingPolicy = cluster.SCHED_RR;

  const start = (runsJobs: boolean) => {
    const worker: Worker = cluster.fork({ BACKGROUND_JOBS: runsJobs ? "1" : "0" });
    background.set(worker.id, runsJobs);
    worker.on("message", (message: { type?: string }) => {
      if (isCountMessage(message)) return void worker.send(tally(message), undefined, () => undefined);
      if (message?.type !== BUS_MESSAGE) return;
      for (const other of Object.values(cluster.workers ?? {})) {
        if (other && other.id !== worker.id && other.isConnected()) other.send(message, undefined, () => undefined);
      }
    });
  };

  cluster.on("exit", (worker, code, signal) => {
    const runsJobs = background.get(worker.id) ?? false;
    background.delete(worker.id);
    if (stopping) {
      if (!background.size) process.exit(0);
      return;
    }
    console.error(`Worker ${worker.process.pid} stopped (${signal || code}).`);
    exits = [...exits.filter((t) => Date.now() - t < 60_000), Date.now()];
    // workers that cannot start would otherwise be restarted for ever
    if (exits.length > count * 3) {
      console.error("Workers keep stopping; giving up.");
      process.exit(1);
    }
    setTimeout(() => start(runsJobs), 1000);
  });

  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.once(sig, () => {
      stopping = true;
      for (const w of Object.values(cluster.workers ?? {})) w?.process.kill("SIGTERM");
      setTimeout(() => process.exit(0), 15_000).unref();
    });
  }

  console.log(`Starting ${count} worker processes.`);
  for (let i = 0; i < count; i++) start(i === 0);
}

/**
 * Starts serving in this process.
 * @param ready told whether this process is the one that runs the background jobs
 */
export function startServer(app: Express, port: string | number, ready: (background: boolean) => void): void {
  startSharedState();
  const background = !cluster.isWorker || process.env.BACKGROUND_JOBS === "1";
  const jobs = background && process.env.DISABLE_SCHEDULER !== "true";
  if (jobs && replicaCount() > 1) console.warn("Several servers: background jobs must run on one only. Set DISABLE_SCHEDULER=true on all the others.");
  // the scheduler also saves the request counts; a process without it saves its own
  if (!jobs) setInterval(() => void flushTelemetry(), 60_000).unref();

  const server = app.listen(port, () => ready(background));
  // longer than a load balancer's usual 60 s idle time, so it never reuses a connection the API is just closing
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  // finish the requests in hand and write what has been counted before the process stops
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.once(sig, () => {
      const end = () => void flushTelemetry().finally(() => process.exit(0));
      server.close(end);
      server.closeIdleConnections();
      setTimeout(end, 10_000).unref();
    });
  }
}
