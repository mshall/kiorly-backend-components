/**
 * Kiorly Pay threat 5 (checkout integrity), redirect side: a checkout only sends the payer to a host this deployment trusts.
 * Allowed hosts = PAY_REDIRECT_HOSTS (comma list; exact host or "*.suffix") plus the hosts of the pay URLs this deployment is configured with
 * (PUBLIC_BASE_URL: Kiorly's own hosted checkout). Only https; http only for localhost outside production.
 * Production: anything else is refused (the caller shows no link and logs the host, never the query). Outside production with no list set, any https host and
 * localhost pass, so local and mock gateways keep working. Pure; the same rule is in every product (Clinic, Pharmacy, Lab, Radiology, Dental; here for Kiorly).
 */
import { apiOrigins, webOrigins } from "./pay-url-registry";
export const PAY_REDIRECT_ENV_KEYS = ["PUBLIC_BASE_URL"] as const;

const hostOf = (u: string | null | undefined) => { try { return u ? new URL(u).hostname.toLowerCase() : null; } catch { return null; } };
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\]|.+\.localhost)$/;

export function payRedirectHosts(env: NodeJS.ProcessEnv = process.env): string[] {
  const listed = (env.PAY_REDIRECT_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  const registered = [apiOrigins(env).canonical, webOrigins(env).canonical].map(hostOf).filter((h): h is string => !!h); // central registry of this environment
  return [...new Set([...listed, ...PAY_REDIRECT_ENV_KEYS.map((k) => hostOf(env[k])).filter((h): h is string => !!h), ...registered])];
}

export function payRedirectAllowed(url: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!url) return false;
  let u: URL; try { u = new URL(url); } catch { return false; }
  const host = u.hostname.toLowerCase(); const prod = env.NODE_ENV === "production";
  if (u.username || u.password) return false;
  if (u.protocol !== "https:" && !(u.protocol === "http:" && !prod && LOCAL.test(host))) return false;
  const listed = (env.PAY_REDIRECT_HOSTS ?? "").trim();
  if (!prod && !listed) return true;
  if (!prod && LOCAL.test(host)) return true;
  return payRedirectHosts(env).some((h) => (h.startsWith("*.") ? host.endsWith(h.slice(1)) && host.length > h.length - 1 : host === h));
}

/** The URL when allowed, otherwise null (and a warning with the host only). */
export function guardCheckoutUrl(url: string | null | undefined, where: string, env: NodeJS.ProcessEnv = process.env, warn: (m: string) => void = (m) => console.warn(m)): string | null {
  if (!url) return null;
  if (payRedirectAllowed(url, env)) return url;
  let host = "invalid"; try { host = new URL(url).hostname; } catch { /* keep "invalid" */ }
  warn(`[pay-redirect] refused a checkout redirect to ${host} (${where}): not in PAY_REDIRECT_HOSTS`);
  return null;
}
