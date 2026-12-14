import { getIdentityService } from "../services/identity-runtime.server";
import { verifyMsg91WidgetAccessToken } from "../services/msg91-widget.server";
import { loginHandoffUrl, safeStorefrontReturnPath } from "../services/login-handoff.server";
import { otpCorrelationId, otpDiagnostic, otpFailureCategory } from "../services/otp-diagnostics.server";
import { shopperOtpError } from "../services/otp-error.server";
import { isAllowedStorefrontOrigin, options, response } from "../services/storefront-api.server";

const VERIFY_WINDOW_MS = 15 * 60 * 1000;
const MAX_VERIFY_ATTEMPTS_PER_IP = 20;
const verifyAttemptsByIp = new Map<string, { count: number; resetAt: number }>();

function clientIp(request: Request) {
  return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
}

function checkVerifyRateLimit(ip: string) {
  const now = Date.now();
  const current = verifyAttemptsByIp.get(ip);
  const entry = !current || current.resetAt <= now ? { count: 0, resetAt: now + VERIFY_WINDOW_MS } : current;
  if (entry.count >= MAX_VERIFY_ATTEMPTS_PER_IP) return false;
  entry.count += 1;
  verifyAttemptsByIp.set(ip, entry);
  return true;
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
  try {
    const body = await request.json() as {
      accessToken?: string;
      consent?: boolean;
      consentSource?: string;
      locale?: string;
      cartToken?: string;
      cartClaimSecret?: string;
      returnPath?: string;
    };
    const phone = await verifyMsg91WidgetAccessToken(body.accessToken ?? "", process.env, fetch, correlationId);
    const service = getIdentityService();
    const consentSource = body.consentSource === "cart-exit-popup" ? "cart-exit-popup" : "otp-login";
    const customer = await service.completeVerifiedPhone(phone, body.consent === true, body.locale ?? null, consentSource);
    await service.claimCart(customer.id, body.cartToken ?? null, body.cartClaimSecret ?? null);
    const handoff = await service.createLoginHandoff(customer.id, safeStorefrontReturnPath(body.returnPath));
    otpDiagnostic("otp.widget.verify.succeeded", correlationId);
    return response(request, { handoffUrl: loginHandoffUrl(handoff.code) });
  } catch (error) {
    otpDiagnostic("otp.widget.verify.failed", correlationId, { category: otpFailureCategory(error) });
    return response(request, { error: shopperOtpError(error) }, 400);
  }
}
