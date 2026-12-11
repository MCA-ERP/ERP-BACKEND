import { onInvalidate } from "./cache-bus";
import { TtlCache } from "./ttl-cache";

/**
 * A short-lived copy of something read for a whole school (the student list, the hostel's beds), shared by every person
 * of that school and by requests that ask at the same moment. Without it each open page re-reads the school's records
 * every time it asks for its counts.
 *
 * A copy is dropped as soon as this API writes to a table it depends on (see TABLE_TAG in lib/write-watch), on every
 * server, and in any case expires after `ttlMs`; a change made straight in the database shows up when it expires.
 */
export type SchoolTag = "roster" | "hostel" | "gate";

export function schoolCache<V>(tags: SchoolTag[], ttlMs: number, max = 300) {
  const cache = new TtlCache<V>(max);
  for (const tag of tags) onInvalidate("school-data", (key) => { if (!key || key === tag) cache.clear(); });
  return {
    /** The copy for this key (a school, or a school and something else), loading it if there is none. */
    get: (key: string, load: () => Promise<V>) => cache.get(key, load, () => ttlMs),
    clear: () => cache.clear(),
  };
}

/** The tables whose changes drop each kind of copy. */
export const TABLE_TAG: Record<string, SchoolTag> = {
  students: "roster", student_enrollments: "roster", grades: "roster", sections: "roster", academic_years: "roster",
  hostels: "hostel", hostel_buildings: "hostel", hostel_floors: "hostel", hostel_rooms: "hostel", hostel_beds: "hostel", hostel_allocations: "hostel",
  hostel_room_types: "hostel", hostel_meal_plans: "hostel", hostel_attendance: "hostel", hostel_applications: "hostel", hostel_room_changes: "hostel", hostel_complaints: "hostel", mess_feedback: "hostel", parent_requests: "hostel",
  gate_alerts: "gate",
};
