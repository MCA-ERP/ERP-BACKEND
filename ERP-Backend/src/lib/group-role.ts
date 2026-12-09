/**
 * The management (education group) login. It belongs to no school and holds no permission and no module, so nothing that
 * trusts a school, a permission or a module ever opens for it. On top of that, the server lets it call only the
 * management portal, the sign-in routes and the Help Centre: a missing school id must never be read as "every school".
 */
export const GROUP_ROLE = "GroupManagement";

/** The routes a management login may call. */
export const groupMayCall = (url: string) => /^\/api\/v1\/(management|auth|help)(\/|\?|$)/.test(url);
