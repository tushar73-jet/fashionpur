import type { IdentityGateway } from "./identity.server";

const production = process.env.NODE_ENV === "production";
// The session is created on account-staging.fashionpur.com but must also be
// sent by the Fashionpur storefront. A __Host- cookie is intentionally
// host-only, so it can never work across those two Fashionpur subdomains.
// __Secure- keeps the HTTPS requirement while allowing the narrowly scoped
// parent-domain cookie we need here.
const COOKIE_NAME = production ? "__Secure-fashionpur_identity" : "fashionpur_identity_dev";
const LEGACY_PRODUCTION_COOKIE_NAME = "__Host-fashionpur_identity";

function cookieValue(request: Request): string | null {
  const raw = request.headers.get("cookie") ?? "";
  const entries = raw.split(";").map((part) => part.trim());
  // Keep accepting the previous host-only cookie until its existing sessions
  // expire, but always issue the parent-domain cookie from this release onward.
  for (const name of production ? [COOKIE_NAME, LEGACY_PRODUCTION_COOKIE_NAME] : [COOKIE_NAME]) {
    const item = entries.find((part) => part.startsWith(`${name}=`));
    if (item) return decodeURIComponent(item.slice(name.length + 1));
  }
  return null;
}

function serialize(token: string, expiresAt: Date) {
  const attributes = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Expires=${expiresAt.toUTCString()}`,
  ];
  if (production) attributes.push("Secure", "Domain=.fashionpur.com");
  return attributes.join("; ");
}

export function noStoreHeaders(headers = new Headers()) {
  headers.set("Cache-Control", "no-store, max-age=0");
  return headers;
}

export function commitCustomerSession(token: string, expiresAt: Date) {
  return serialize(token, expiresAt);
}

export function destroyCustomerSession() {
  const expired = (name: string, domain?: string) => `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${production ? "; Secure" : ""}${domain ? `; Domain=${domain}` : ""}`;
  return production
    ? [expired(COOKIE_NAME, ".fashionpur.com"), expired(LEGACY_PRODUCTION_COOKIE_NAME)]
    : [expired(COOKIE_NAME)];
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
