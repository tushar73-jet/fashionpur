import crypto from "node:crypto";
import prisma from "../db.server";
import { getIdentityService } from "../services/identity-runtime.server";
import { isAllowedStorefrontOrigin, options, requireCustomerSession, response } from "../services/storefront-api.server";

const hashSecret = (value: string) => crypto.createHash("sha256").update(value).digest("hex");

export async function loader({ request }: { request: Request }) {
  if (request.method === "OPTIONS") return options(request);
  return response(request, { error: "Method not allowed." }, 405);
}

/**
 * Links an active storefront cart created by an already signed-in shopper to
 * their verified IdentityCustomer. Requires:
 *  1) Allowed storefront Origin
 *  2) Valid HttpOnly Identity session cookie
 *  3) Matching 256-bit browser cart claim secret
 *  4) Cart is unowned or already owned by this exact customer
 */
export async function action({ request }: { request: Request }) {
  if (request.method === "OPTIONS") return options(request);
  if (!isAllowedStorefrontOrigin(request)) {
    return response(request, { error: "Storefront origin is not allowed." }, 403);
  }
  try {
    const service = getIdentityService();
    const { identity } = await requireCustomerSession(request, service);
    const body = await request.json().catch(() => null) as {
      cartToken?: string;
      cartClaimSecret?: string;
    } | null;

    const cartToken = typeof body?.cartToken === "string" ? body.cartToken.trim() : "";
    const claimSecret = typeof body?.cartClaimSecret === "string" ? body.cartClaimSecret.trim() : "";
    if (cartToken.length < 4 || cartToken.length > 255 || claimSecret.length < 32 || claimSecret.length > 256) {
      return response(request, { error: "Invalid cart claim." }, 400);
    }

    const updated = await prisma.customerCart.updateMany({
      where: {
        shopifyCartToken: cartToken,
        claimSecretHash: hashSecret(claimSecret),
        status: "active",
        OR: [{ customerId: null }, { customerId: identity.id }],
      },
      data: { customerId: identity.id },
    });

    return response(request, { ok: true, claimed: updated.count > 0 });
  } catch (error) {
    if (error instanceof Response) {
      return response(request, { error: error.status === 401 ? "Unauthorized." : "Invalid request." }, error.status);
    }
    return response(request, { error: "Unable to link cart." }, 500);
  }
}
