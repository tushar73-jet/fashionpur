import prisma from "../db.server";
import { authenticate } from "../shopify.server";
import { normalizePhone } from "./identity.server";
import { getIdentityService } from "./identity-runtime.server";

type OrderWebhookPayload = {
  id?: number | string;
  admin_graphql_api_id?: string;
  name?: string;
  financial_status?: string | null;
  fulfillment_status?: string | null;
  order_status_url?: string | null;
  total_price?: string | number | null;
  currency?: string | null;
  created_at?: string | null;
  cart_token?: string | null;
  phone?: string | null;
  customer?: { id?: number | string; phone?: string | null } | null;
  shipping_address?: { phone?: string | null; country_code?: string | null } | null;
  fulfillments?: Array<{ tracking_url?: string | null; tracking_urls?: string[] }>;
};

export async function processOrderWebhookPayload(payload: OrderWebhookPayload) {
  const shopifyOrderId = payload.admin_graphql_api_id || (payload.id ? `gid://shopify/Order/${payload.id}` : null);
  if (!shopifyOrderId || !payload.name) return { processed: false as const, reason: "missing_order_id" };

  const shopifyCustomerId = payload.customer?.id ? `gid://shopify/Customer/${payload.customer.id}` : null;
  const countryHint = payload.shipping_address?.country_code ?? "IN";
  const rawPhone = payload.customer?.phone || payload.phone || payload.shipping_address?.phone || null;
  const normalizedPhone = rawPhone ? normalizePhone(rawPhone, countryHint)?.e164 ?? null : null;

  // Cart conversion must not depend on an Identity match: webhooks can arrive
  // before a customer link is available or omit customer data entirely.
  if (payload.cart_token) {
    const matchingCarts = await prisma.customerCart.findMany({ select: { id: true }, where: { shopifyCartToken: payload.cart_token } });
    if (matchingCarts.length) {
      const cartIds = matchingCarts.map((cart) => cart.id);
      await prisma.customerCart.updateMany({ where: { id: { in: cartIds }, status: "active" }, data: { status: "converted", recoveredAt: new Date() } });
      await prisma.cartRecoveryReminder.updateMany({
        where: { cartId: { in: cartIds }, status: { not: "cancelled" } },
        data: { status: "cancelled", cancelledAt: new Date(), cancelReason: "order_completed" },
      });
    }
  }

  const customer = await prisma.identityCustomer.findFirst({
    where: {
      OR: [
        ...(shopifyCustomerId ? [{ shopifyCustomerId }] : []),
        ...(normalizedPhone ? [{ phone: normalizedPhone }] : []),
      ],
    },
  });
  // Shopify does not always include cart_token. When the verified identity is
  // known, fail safely by cancelling unsent reminders on its active carts.
  if (!payload.cart_token && customer) {
    const carts = await prisma.customerCart.findMany({ select: { id: true }, where: { customerId: customer.id, status: "active" } });
    if (carts.length) {
      await prisma.cartRecoveryReminder.updateMany({
        where: { cartId: { in: carts.map((cart) => cart.id) }, status: { not: "cancelled" } },
        data: { status: "cancelled", cancelledAt: new Date(), cancelReason: "order_completed_without_cart_token" },
      });
    }
  }
  if (!customer) return { processed: false as const, reason: "no_matching_identity" };

  if (shopifyCustomerId && !customer.shopifyCustomerId) {
    await prisma.identityCustomer.updateMany({
      where: { id: customer.id, shopifyCustomerId: null },
      data: { shopifyCustomerId },
    });
  }

  const trackingCandidate =
    payload.fulfillments?.find((f) => f.tracking_url)?.tracking_url
    ?? payload.fulfillments?.flatMap((f) => f.tracking_urls ?? []).find(Boolean)
    ?? payload.order_status_url
    ?? null;
  const trackingUrl = trackingCandidate && trackingCandidate.startsWith("https://") ? trackingCandidate : null;
  const totalAmount = payload.total_price != null && Number.isFinite(Number(payload.total_price))
    ? Number(payload.total_price)
    : null;

  await getIdentityService().upsertSyncedOrders(customer.id, [
    {
      shopifyOrderId,
      orderName: payload.name,
      financialStatus: payload.financial_status ?? null,
      fulfillmentStatus: payload.fulfillment_status ?? null,
      trackingUrl,
      totalAmount,
      currencyCode: payload.currency ?? null,
      orderedAt: payload.created_at ? new Date(payload.created_at) : new Date(),
    },
  ]);

  return { processed: true as const, customerId: customer.id, shopifyOrderId };
}

export async function handleOrderWebhookRequest(request: Request) {
  const { payload, topic, shop } = await authenticate.webhook(request);
  const result = await processOrderWebhookPayload(payload as OrderWebhookPayload);
  console.info(JSON.stringify({ event: "shopify.webhook.order", topic, shop, processed: result.processed }));
  return new Response(null, { status: 200 });
}
