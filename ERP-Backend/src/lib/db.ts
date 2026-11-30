import { HttpError } from "./http-error";

/** Unwrap a Supabase response, mapping Postgres errors onto HTTP errors. */
export function check<T>(res: { data: T | null; error: { code?: string; message: string } | null }): T {
  if (res.error) {
    if (res.error.code === "23505") throw new HttpError(409, "A record with the same unique value already exists.");
    if (res.error.code === "23503") throw new HttpError(400, "Referenced record does not exist or is still in use.");
    // a rule written for people (the hostel bed rules of migration 133) is passed on in its own words
    if (res.error.code === "23514" && res.error.message.startsWith("HOSTEL: ")) throw new HttpError(409, res.error.message.slice(8));
    if (res.error.code === "23514") throw new HttpError(400, "A value violates a database rule.");
    throw new HttpError(500, res.error.message);
  }
  return res.data as T;
}
