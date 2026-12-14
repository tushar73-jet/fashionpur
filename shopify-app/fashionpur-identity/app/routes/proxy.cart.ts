import crypto from "node:crypto";
import type { Prisma } from "@prisma/client";
import prisma from "../db.server";
import { authenticate } from "../shopify.server";
import { noStoreHeaders } from "../services/customer-session.server";

type CartPayload = {
  token?: string;
  currency?: string;
  total_price?: number;
  items?: Array<{
    variant_id?: number | string;
    product_id?: number | string;
    title?: string;
    quantity?: number;
    final_price?: number;
    image?: string;
  }>;
};

function safeCartImage(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 1000) return null;
  if (trimmed.startsWith("https://") || trimmed.startsWith("//")) return trimmed;
  return null;
}

function hashSecret(secret: string): string {
  return crypto.createHash("sha256").update(secret).digest("hex");
}

function secretsMatch(storedHex: string, incomingHex: string): boolean {
  if (storedHex.length !== incomingHex.length) return false;
  return crypto.timingSafeEqual(Buffer.from(storedHex, "hex"), Buffer.from(incomingHex, "hex"));
}

export async function action({ request }: { request: Request }) {
  await authenticate.public.appProxy(request);
  const headers = noStoreHeaders();
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers });

  const cart = await request.json().catch(() => null) as CartPayload | null;
  const claimSecret = request.headers.get("x-fashionpur-cart-claim");
  if (
    !cart
    || typeof cart.token !== "string"
    || cart.token.length < 4
    || cart.token.length > 255
    || !claimSecret
    || claimSecret.length < 32
    || claimSecret.length > 256
    || !Array.isArray(cart.items)
  ) {
    return new Response("Invalid cart", { status: 400, headers });
  }

  const secretHash = hashSecret(claimSecret);
  const currencyCode = typeof cart.currency === "string" ? cart.currency.trim().slice(0, 10) || null : null;
  const totalAmount = typeof cart.total_price === "number" && Number.isFinite(cart.total_price) && cart.total_price >= 0
    ? Math.round(cart.total_price) / 100
    : 0;

  const lines = cart.items
    .filter((item) => item && item.variant_id && typeof item.title === "string" && item.title.trim())
    .slice(0, 100)
    .map((item) => {
      const quantity = Math.min(1000, Math.max(0, Math.trunc(Number(item.quantity ?? 0))));
      const unitPrice = typeof item.final_price === "number" && Number.isFinite(item.final_price) && item.final_price >= 0
        ? Math.round(item.final_price) / 100
        : null;
      return {
        id: crypto.randomUUID(),
        variantId: String(item.variant_id).slice(0, 64),
        productId: item.product_id ? String(item.product_id).slice(0, 64) : null,
        title: item.title!.trim().slice(0, 300),
        quantity,
        unitPrice,
        imageUrl: safeCartImage(item.image),
      };
    })
    .filter((line) => line.quantity > 0);

  const status = lines.length > 0 ? "active" : "cleared";

  const outcome = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const existing = await tx.customerCart.findUnique({ where: { shopifyCartToken: cart.token! } });
    if (existing?.claimSecretHash && !secretsMatch(existing.claimSecretHash, secretHash)) {
      return "forbidden" as const;
    }
    const saved = existing
      ? await tx.customerCart.update({
          where: { id: existing.id },
          data: {
            claimSecretHash: existing.claimSecretHash ?? secretHash,
            currencyCode,
            totalAmount,
            status,
            lastActivityAt: new Date(),
          },
        })
      : await tx.customerCart.create({
          data: {
            id: crypto.randomUUID(),
            shopifyCartToken: cart.token!,
            claimSecretHash: secretHash,
            currencyCode,
            totalAmount,
            status,
            lastActivityAt: new Date(),
          },
        });
    await tx.customerCartLine.deleteMany({ where: { cartId: saved.id } });
    if (lines.length) await tx.customerCartLine.createMany({ data: lines.map((line) => ({ ...line, cartId: saved.id })) });
    return "ok" as const;
  });

  if (outcome === "forbidden") return new Response("Forbidden", { status: 403, headers });
  return new Response(null, { status: 204, headers });
}
