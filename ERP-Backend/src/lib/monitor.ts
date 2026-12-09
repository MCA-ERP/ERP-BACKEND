/**
 * Error alerts (Sentry), switched on only when SENTRY_DSN is set. What leaves the server is the error and where in the
 * code it happened: no request body, headers, cookies, signed-in person or log lines, and anything that looks like an
 * email address, a number or a database value is blanked out of the message. Student and health details stay here.
 */
type Sentry = typeof import("@sentry/node");
let sentry: Sentry | null = null;

export const blank = (text: string) => text
  .replace(/[^\s@"'(]+@[^\s@"')]+\.[A-Za-z]{2,}/g, "[email]")
  .replace(/=\([^)]*\)/g, "=([value])")
  .replace(/"[^"]{0,200}"|'[^']{0,200}'/g, "[value]")
  .replace(/\d[\d -]{4,}\d/g, "[number]");

/** Removes everything about the request and the person from a report before it is sent. */
export function scrub<T extends { message?: string; request?: unknown; user?: unknown; extra?: unknown; breadcrumbs?: unknown; exception?: { values?: { value?: string }[] } }>(event: T): T {
  delete event.request;
  delete event.user;
  delete event.extra;
  delete event.breadcrumbs;
  if (event.message) event.message = blank(event.message);
  for (const v of event.exception?.values ?? []) if (v.value) v.value = blank(v.value);
  return event;
}

export function startMonitoring(): void {
  const dsn = process.env.SENTRY_DSN;
  if (!dsn || sentry) return;
  // loaded only when it is used
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  sentry = require("@sentry/node") as Sentry;
  sentry.init({ dsn, environment: process.env.NODE_ENV ?? "development", sendDefaultPii: false, tracesSampleRate: 0, maxBreadcrumbs: 0, beforeSend: (event) => scrub(event) });
}

export function reportError(error: unknown): void {
  sentry?.captureException(error);
}
