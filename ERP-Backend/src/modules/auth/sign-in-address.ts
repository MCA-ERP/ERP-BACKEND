/**
 * The platform team signs in at admin.<domain> and schools at erp.<domain>. Which address a sign-in came from is read
 * from the browser's Origin header. Other addresses (localhost, previews, one shared domain) have no rule.
 */
export type SignInAddress = "admin" | "erp" | null;

export function signInAddressOf(origin: string | undefined): SignInAddress {
  let host = "";
  try { host = new URL(origin ?? "").hostname.toLowerCase(); } catch { return null; }
  return host.startsWith("admin.") ? "admin" : host.startsWith("erp.") ? "erp" : null;
}
