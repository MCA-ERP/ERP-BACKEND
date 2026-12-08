import { supabaseAdmin } from "../../db/client";

/** Counted from the last change we recorded, or from when the account was made. 0 days means passwords never expire. */
export function passwordExpired(days: number, changedAt: unknown, createdAt: string | undefined, now = Date.now()): boolean {
  if (!days) return false;
  const since = Date.parse(typeof changedAt === "string" ? changedAt : (createdAt ?? ""));
  return Number.isFinite(since) && now - since > days * 86_400_000;
}

export async function notePasswordChanged(authUserId: string): Promise<void> {
  const { error } = await supabaseAdmin.auth.admin.updateUserById(authUserId, { app_metadata: { password_changed_at: new Date().toISOString() } });
  if (error) console.error("Could not note the password change:", error.message);
}
