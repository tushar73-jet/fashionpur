import { createHash } from "node:crypto";
import { normalizePhone } from "../services/identity.server";
import { getIdentityService } from "../services/identity-runtime.server";
import { verifyMsg91WidgetAccessToken } from "../services/msg91-widget.server";
import { loginHandoffUrl, safeStorefrontReturnPath } from "../services/login-handoff.server";
import { otpCorrelationId, otpDiagnostic, otpFailureCategory } from "../services/otp-diagnostics.server";
import { shopperOtpError } from "../services/otp-error.server";
import { syncIdentityWithShopify } from "../services/shopify-customer.server";
import { isAllowedStorefrontOrigin, options, response } from "../services/storefront-api.server";

const VERIFY_WINDOW_MS = 15 * 60 * 1000;
const MAX_VERIFY_ATTEMPTS_PER_IP = 20;
const TOKEN_REPLAY_TTL_MS = 20 * 60 * 1000;
const verifyAttemptsByIp = new Map<string, { count: number; resetAt: number }>();
const consumedAccessTokens = new Map<string, number>();

function clientIp(request: Request) {
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
}

function checkVerifyRateLimit(ip: string) {
  const now = Date.now();
  if (verifyAttemptsByIp.size > 1_000) {
    for (const [key, value] of verifyAttemptsByIp.entries()) {
      if (value.resetAt <= now) verifyAttemptsByIp.delete(key);
    }
  }
  const current = verifyAttemptsByIp.get(ip);
  const entry = !current || current.resetAt <= now ? { count: 0, resetAt: now + VERIFY_WINDOW_MS } : current;
  if (entry.count >= MAX_VERIFY_ATTEMPTS_PER_IP) return false;
  entry.count += 1;
  verifyAttemptsByIp.set(ip, entry);
  return true;
}

function claimAccessTokenOnce(accessToken: string): string | null {
  const trimmed = accessToken.trim();
  if (!trimmed) return null;
  const now = Date.now();
  if (consumedAccessTokens.size > 2_000) {
    for (const [hash, expiresAt] of consumedAccessTokens.entries()) {
      if (expiresAt <= now) consumedAccessTokens.delete(hash);
    }
  }
  const digest = createHash("sha256").update(trimmed).digest("hex");
  const existing = consumedAccessTokens.get(digest);
  if (existing && existing > now) return null;
  consumedAccessTokens.set(digest, now + TOKEN_REPLAY_TTL_MS);
  return digest;
}

export async function loader({ request }: { request: Request }) {
  if (request.method === "OPTIONS") return options(request);
  return response(request, { error: "Method not allowed." }, 405);
}

/** Completes login only after MSG91 has verified the Widget access token server-side. */
export async function action({ request }: { request: Request }) {
  if (request.method === "OPTIONS") return options(request);
  if (!isAllowedStorefrontOrigin(request)) return response(request, { error: "Storefront origin is not allowed." }, 403);
  const correlationId = otpCorrelationId(request);
  if (!checkVerifyRateLimit(clientIp(request))) {
    otpDiagnostic("otp.widget.verify.rate_limited", correlationId);
    return response(request, { error: "Too many verification attempts. Please wait and try again." }, 429);
  }
  otpDiagnostic("otp.widget.verify.started", correlationId);
  let claimedDigest: string | null = null;
  let verifiedWithProvider = false;
  try {
    const body = await request.json() as {
      accessToken?: string;
      expectedPhone?: string | null;
      consent?: boolean;
      consentSource?: string;
      locale?: string;
      cartToken?: string;
      cartClaimSecret?: string;
      returnPath?: string;
    };
    const rawToken = body.accessToken ?? "";
    claimedDigest = claimAccessTokenOnce(rawToken);
    if (!claimedDigest) {
      throw new Error("Access token already verified.");
    }
    const phone = await verifyMsg91WidgetAccessToken(rawToken, process.env, fetch, correlationId);
    verifiedWithProvider = true;
    if (body.expectedPhone) {
      const normalizedExpected = normalizePhone(body.expectedPhone);
      if (!normalizedExpected || normalizedExpected.e164 !== phone) {
        throw new Error("Mobile number mismatch. Verification was rejected.");
      }
    }
    const service = getIdentityService();
    const consentSource = body.consentSource === "cart-exit-popup" ? "cart-exit-popup" : "otp-login";
    // The login popup has one clear WhatsApp notice instead of an optional
    // checkbox. Only its affirmative login acknowledgement can record the
    // server-owned notice after provider verification.
    const customer = await service.completeVerifiedPhone(phone, body.consent === true, body.locale ?? null, consentSource);
    await service.claimCart(customer.id, body.cartToken ?? null, body.cartClaimSecret ?? null);
    await Promise.race([
      syncIdentityWithShopify(customer, service).catch(() => null),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
    const handoff = await service.createLoginHandoff(customer.id, safeStorefrontReturnPath(body.returnPath));
    const handoffUrl = loginHandoffUrl(handoff.code);
    otpDiagnostic("otp.widget.verify.succeeded", correlationId);
    return response(request, { handoffUrl });
  } catch (error) {
    if (claimedDigest && !verifiedWithProvider) {
      consumedAccessTokens.delete(claimedDigest);
    }
    otpDiagnostic("otp.widget.verify.failed", correlationId, { category: otpFailureCategory(error) });
    return response(request, { error: shopperOtpError(error) }, 400);
  }
}
