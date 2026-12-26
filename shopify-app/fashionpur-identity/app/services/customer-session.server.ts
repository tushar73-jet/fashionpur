import type { IdentityGateway } from "./identity.server";

const production = process.env.NODE_ENV === "production";
// Use a parent-domain __Secure- cookie when served under *.fashionpur.com so
// the storefront and account subdomain share sessions, and fall back to a
// host-only __Host- cookie when served from another HTTPS host (e.g. .vercel.app).
const SHARED_COOKIE_NAME = production ? "__Secure-fashionpur_identity" : "fashionpur_identity_dev";
const HOST_COOKIE_NAME = production ? "__Host-fashionpur_identity" : "fashionpur_identity_dev";

function requestHostname(request?: Request): string {
  if (!request) return "";
  const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const hostHeader = request.headers.get("host")?.split(",")[0]?.trim();
  const raw = (forwardedHost || hostHeader || "").replace(/:\d+$/, "").toLowerCase();
  if (raw) return raw;
  try {
    return new URL(request.url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function usesSharedFashionpurCookie(request?: Request): boolean {
  if (!production) return false;
  const host = requestHostname(request);
  return host === "fashionpur.com" || host.endsWith(".fashionpur.com");
}

function cookieValue(request: Request): string | null {
  const raw = request.headers.get("cookie") ?? "";
  const entries = raw.split(";").map((part) => part.trim());
  const candidates = production ? [SHARED_COOKIE_NAME, HOST_COOKIE_NAME] : [HOST_COOKIE_NAME];
  for (const name of candidates) {
    const item = entries.find((part) => part.startsWith(`${name}=`));
    if (item) return decodeURIComponent(item.slice(name.length + 1));
  }
  return null;
}

function serialize(token: string, expiresAt: Date, request?: Request) {
  const shared = usesSharedFashionpurCookie(request);
  const name = shared ? SHARED_COOKIE_NAME : HOST_COOKIE_NAME;
  const attributes = [
    `${name}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Expires=${expiresAt.toUTCString()}`,
  ];
  if (production) {
    attributes.push("Secure");
    if (shared) attributes.push("Domain=.fashionpur.com");
  }
  return attributes.join("; ");
}

function expired(name: string, domain?: string) {
  const attributes = [
    `${name}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (production) {
    attributes.push("Secure");
    if (domain) attributes.push(`Domain=${domain}`);
  }
  return attributes.join("; ");
}

export function noStoreHeaders(headers = new Headers()) {
  headers.set("Cache-Control", "no-store, max-age=0");
  return headers;
}

export function commitCustomerSession(token: string, expiresAt: Date, request?: Request) {
  return serialize(token, expiresAt, request);
}

export function destroyCustomerSession(request?: Request): string[] {
  if (!production) return [expired(HOST_COOKIE_NAME)];
  const host = requestHostname(request);
  if (!host || host === "fashionpur.com" || host.endsWith(".fashionpur.com")) {
    return [expired(SHARED_COOKIE_NAME, ".fashionpur.com"), expired(HOST_COOKIE_NAME)];
  }
  return [expired(HOST_COOKIE_NAME)];
}

export async function requireCustomerSession(request: Request, service: IdentityGateway) {
  const session = await service.getSession(cookieValue(request));
  if (!session) throw new Response("Unauthorized", { status: 401, headers: noStoreHeaders() });
  return session;
}

export function sessionTokenFromRequest(request: Request) {
  return cookieValue(request);
}

export function assertCsrf(actual: string | null, expected: string) {
  if (!actual || actual !== expected) throw new Response("Invalid request", { status: 403, headers: noStoreHeaders() });
}
