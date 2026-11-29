import { supabaseAdmin } from "../../db/client";
import { invalidate, onInvalidate } from "./cache-bus";
import { TtlCache } from "./ttl-cache";

const TTL_MS = 60_000;
const cache = new TtlCache<string[]>();
const limitCache = new TtlCache<string[] | null>();
onInvalidate("permissions", () => {
  cache.clear();
  limitCache.clear();
});

/** Permission codes granted to a role (cached briefly; cleared when an admin edits a role). */
export async function getRolePermissions(roleId: string): Promise<string[]> {
  return cache.get(
    roleId,
    async () => {
      const { data, error } = await supabaseAdmin.from("role_permissions").select("permissions(code)").eq("role_id", roleId);
      if (error) throw new Error(error.message);
      return (data ?? [])
        .map((row) => (row.permissions as unknown as { code?: string } | null)?.code)
        .filter((c): c is string => Boolean(c));
    },
    () => TTL_MS
  );
}

export function clearPermissionCache(): void {
  invalidate("permissions");
}

/** Modules a role is limited to, or null when it may open every module its school has. */
export async function getRoleModuleLimit(roleId: string): Promise<string[] | null> {
  return limitCache.get(
    roleId,
    async () => {
      const { data } = await supabaseAdmin.from("role_modules").select("module_code").eq("role_id", roleId);
      const rows = ((data ?? []) as { module_code: string }[]).map((r) => r.module_code);
      return rows.length ? rows : null;
    },
    () => TTL_MS
  );
}
