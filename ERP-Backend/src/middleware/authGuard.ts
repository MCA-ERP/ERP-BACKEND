import { Request, Response, NextFunction } from "express";
import { supabaseAdmin } from "../../db/client";
import { onInvalidate } from "../lib/cache-bus";
import { TtlCache } from "../lib/ttl-cache";
import { authCacheMs, verifyAccessToken, type Verification } from "../lib/token-identity";
import { getRolePermissions, getRoleModuleLimit } from "../lib/permissions";
import { getEntitlements } from "../lib/entitlements";
import { checkSession, sessionIdOf } from "../lib/sessions";
import { maintenanceState, parentMayContinue } from "../lib/maintenance";
import { getSetting } from "../modules/admin/settings.service";
import { GROUP_ROLE, groupMayCall } from "../lib/group-role";

export interface AuthenticatedUser {
  id: string;
  email: string;
  role: string;
  roleDisplayName?: string;
  institutionId?: string;
  campusId?: string;
  profileId?: string;
  /** Permission codes granted to the role. SuperAdmin bypasses permission checks. */
  permissions: string[];
  /** Module codes the user's school may use (plan + overrides). SuperAdmin bypasses module checks. */
  modules: string[];
  /** The person's name, for greetings and the sidebar. */
  fullName?: string;
  roleId?: string;
  /** "campus" = sees only their own campus's records where a module supports it. */
  dataScope?: "school" | "campus";
  /** True until the user replaces the temporary password an admin gave them. */
  mustChangePassword?: boolean;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
      /** The token check already done for this request (the rate limiter needs it before the routes do). */
      verification?: { token: string; result: Verification };
    }
  }
}

/**
 * Comma-separated emails allowed to act as SuperAdmin before any user_profiles
 * row exists (first-time bootstrap). Empty by default: no implicit admins.
 */
function bootstrapSuperAdmins(): string[] {
  return (process.env.SUPER_ADMIN_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

interface ProfileRow {
  id: string;
  status: string | null;
  must_change_password: boolean | null;
  role_id: string;
  institution_id: string | null;
  campus_id: string | null;
  first_name: string | null;
  last_name: string | null;
  admin_access?: Record<string, boolean> | null;
  roles: unknown;
}

const profiles = new TtlCache<ProfileRow | null>();
/** Profile id to sign-in id, so that a change to one person's profile does not mean searching everyone's. */
const signInOf = new Map<string, string>();
onInvalidate("profile", (key) => {
  if (!key) return profiles.clear();
  profiles.delete(signInOf.get(key) ?? key);
  profiles.veto((p, authId) => authId === key || p?.id === key);
});

/**
 * The caller's profile, kept as briefly as the token check. Only an account in good standing is kept, so switching an
 * account back on or replacing a temporary password works at once; a change made through the API clears it
 * (see lib/write-watch).
 */
function loadProfile(authUserId: string): Promise<ProfileRow | null> {
  return profiles.get(
    authUserId,
    async () => {
      const { data } = await supabaseAdmin
        .from("user_profiles")
        .select("id, status, must_change_password, role_id, institution_id, campus_id, first_name, last_name, admin_access, roles:role_id(name, display_name, data_scope)")
        .eq("auth_user_id", authUserId)
        .maybeSingle();
      const row = data as unknown as ProfileRow | null;
      if (signInOf.size > 100_000) {
        signInOf.clear();
        profiles.clear();
      }
      if (row?.id) signInOf.set(row.id, authUserId);
      return row;
    },
    (p) => (p && (!p.status || p.status === "active") && p.must_change_password !== true && (p.roles as { name?: string } | null)?.name ? authCacheMs() : 0)
  );
}

/**
 * Verifies the Supabase JWT and resolves the caller's role from user_profiles.
 * Every request must carry a valid Bearer token; the role is never taken from
 * client-supplied headers.
 */
export async function authGuard(req: Request, res: Response, next: NextFunction): Promise<void> {
  const token = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];

  if (!token) {
    res.status(401).json({ error: "Authentication required." });
    return;
  }

  try {
    const verified = req.verification?.token === token ? req.verification.result : await verifyAccessToken(token);

    if (!verified.ok) {
      if (verified.reason === "unavailable") res.status(503).json({ error: "Sign-in could not be checked just now. Please try again." });
      else res.status(401).json({ error: "Your session has expired, please log in again." });
      return;
    }

    const authUserId = verified.user.id;
    const email = (verified.user.email || "").toLowerCase();

    // the session and the profile do not depend on each other, so they are read together
    const sid = sessionIdOf(token);
    const [state, profile] = await Promise.all([sid ? checkSession(sid) : null, loadProfile(authUserId)]);
    if (state) {
      if (state === "revoked" || state === "idle") {
        res.status(401).json({ error: state === "revoked" ? "This session was ended. Please sign in again." : "You were signed out after being idle. Please sign in again.", code: "SESSION_ENDED" });
        return;
      }
    }

    if (!profile) {
      // the first administrator: only an email address that has been confirmed counts
      if (email && verified.user.email_confirmed_at && bootstrapSuperAdmins().includes(email)) {
        req.user = {
          id: authUserId,
          email,
          role: "SuperAdmin",
          roleDisplayName: "Super Administrator",
          permissions: [],
          modules: [],
        };
        return next();
      }
      res.status(403).json({ error: "No ERP profile is assigned to this account." });
      return;
    }

    if (profile.status && profile.status !== "active") {
      res.status(403).json({ error: `Account is ${profile.status}.` });
      return;
    }

    const roleData = (profile.roles as unknown as { name?: string; display_name?: string; data_scope?: "school" | "campus" }) || {};
    if (!roleData.name) {
      res.status(403).json({ error: "No role is assigned to this account." });
      return;
    }

    // a management login belongs to no school and opens only the management portal and the sign-in routes
    const group = roleData.name === GROUP_ROLE;
    if (group && (profile.institution_id || !groupMayCall(req.originalUrl ?? ""))) {
      res.status(403).json({ error: profile.institution_id ? "This management login is linked to a school. Contact My Class Assist support." : "A management login can open only the Management portal." });
      return;
    }

    // Planned work: school users see the message while the platform team keeps working.
    if ((profile.institution_id || group) && roleData.name !== "SuperAdmin") {
      const m = await maintenanceState();
      if (m.active) {
        const readOnly = roleData.name === "Parent" && (await getSetting<boolean>("maintenance.parent_read_only", false));
        if (!parentMayContinue(readOnly, roleData.name, req.method, req.originalUrl.split("?")[0])) {
          res.status(503).json({ error: readOnly ? `You can look but not change anything during maintenance. ${m.message}` : m.message, code: "MAINTENANCE", ends_at: m.ends_at });
          return;
        }
      }
    }

    // A school that is not live (or whose subscription lapsed) cannot use the product.
    let modules: string[] = [];
    if (profile.institution_id && roleData.name !== "SuperAdmin") {
      const ent = await getEntitlements(profile.institution_id);
      if (ent.status === "Pending" || ent.status === "Suspended" || ent.status === "Inactive") {
        res.status(403).json({ error: `This school is ${ent.status.toLowerCase()}. Contact My Class Assist support.`, code: "SCHOOL_INACTIVE" });
        return;
      }
      if (ent.status === "Expired" && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
        res.status(403).json({ error: "The subscription has expired. The portal is read-only until it is renewed.", code: "SUBSCRIPTION_EXPIRED" });
        return;
      }
      modules = ent.modules;
      // a role can be limited to some of the modules its school has
      const limit = await getRoleModuleLimit(profile.role_id);
      if (limit) modules = modules.filter((m) => limit.includes(m));
    }

    // a temporary password (known to whoever made the account) opens nothing but the sign-in routes until it is replaced
    if (profile.must_change_password === true && !(req.originalUrl ?? "").startsWith("/api/v1/auth/")) {
      res.status(403).json({ error: "Set your own password before using the portal.", code: "PASSWORD_CHANGE_REQUIRED" });
      return;
    }

    req.user = {
      id: authUserId,
      profileId: profile.id,
      fullName: `${profile.first_name ?? ""} ${profile.last_name ?? ""}`.trim() || undefined,
      roleId: profile.role_id,
      dataScope: roleData.data_scope === "campus" ? "campus" : "school",
      email,
      role: roleData.name,
      roleDisplayName: roleData.display_name || roleData.name,
      institutionId: profile.institution_id ?? undefined,
      campusId: profile.campus_id ?? undefined,
      permissions: group ? [] : limitAdminPermissions(await getRolePermissions(profile.role_id), roleData.name, profile.admin_access ?? undefined),
      modules,
      mustChangePassword: profile.must_change_password === true,
    };

    next();
  } catch (err: unknown) {
    console.error("Auth verification failed:", err);
    res.status(500).json({ error: "Authentication verification failed" });
  }
}

/** Which permissions each area of a school administrator's access switches off. */
export const ACCESS_PERMISSIONS: Record<string, string[]> = {
  users: ["admin.users.manage"],
  fees: ["finance.fees.manage", "finance.payment.collect"],
  settings: ["admin.settings.manage"],
  reports: ["finance.reports.view"],
};

/** A school administrator that was switched off for an area loses that area's permissions. Everyone else is unchanged. */
export function limitAdminPermissions(permissions: string[], role: string | undefined, access: Record<string, boolean> | null | undefined): string[] {
  if (role !== "InstitutionAdmin" || !access) return permissions;
  const off = new Set(Object.entries(ACCESS_PERMISSIONS).filter(([area]) => access[area] === false).flatMap(([, codes]) => codes));
  return off.size ? permissions.filter((p) => !off.has(p)) : permissions;
}
