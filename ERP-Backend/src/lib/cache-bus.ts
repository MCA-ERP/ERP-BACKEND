/**
 * "Forget what you cached" messages. A change made through one API instance has to reach the caches of the others:
 * worker processes hear it from the process that started them, other servers through Redis (see lib/shared-state).
 * A message that gets lost costs only time: every cache here also expires on its own.
 */
export type Topic = "profile" | "auth-user" | "auth-token" | "session" | "entitlements" | "permissions" | "pages" | "settings" | "ip-lists" | "management" | "alerts" | "school-data";

type Listener = (key?: string) => void;
type Transport = (topic: Topic, key?: string) => void;

const listeners = new Map<Topic, Listener[]>();
const transports: Transport[] = [];

export function onInvalidate(topic: Topic, listener: Listener): void {
  listeners.set(topic, [...(listeners.get(topic) ?? []), listener]);
}

/** Clears this process's copy only: for messages that arrived from another instance. */
export function invalidateLocal(topic: Topic, key?: string): void {
  for (const listener of listeners.get(topic) ?? []) listener(key);
}

/** Clears the copy here and tells the other instances. */
export function invalidate(topic: Topic, key?: string): void {
  invalidateLocal(topic, key);
  for (const send of transports) send(topic, key);
}

export function addTransport(send: Transport): void {
  transports.push(send);
}
