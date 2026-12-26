import crypto from "node:crypto";
import prisma from "../db.server";
import { noStoreHeaders } from "../services/customer-session.server";
import { normalizePhone } from "../services/identity.server";
import { getIdentityService } from "../services/identity-runtime.server";

const OPT_OUT_PATTERN = /^(stop|unsubscribe|opt\s*out|cancel|end|quit)\b/i;

function isAuthorizedWebhook(request: Request): boolean | "unconfigured" {
  const expected = process.env.WHATSAPP_WEBHOOK_SECRET?.trim() || "";
  if (!expected) return "unconfigured";
  const url = new URL(request.url);
  const supplied =
    request.headers.get("x-fashionpur-webhook-secret")?.trim()
    || url.searchParams.get("token")?.trim()
    || "";
  if (!supplied) return false;
  const expectedBuf = Buffer.from(expected);
  const suppliedBuf = Buffer.from(supplied);
  if (expectedBuf.length !== suppliedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, suppliedBuf);
}

export function isWhatsappOptOutMessage(text: string | null | undefined): boolean {
  if (!text) return false;
  return OPT_OUT_PATTERN.test(text.trim());
}

export function normalizeDeliveryStatus(raw: string | null | undefined): string | null {
  const value = raw?.trim().toLowerCase() ?? "";
  if (!value) return null;
  if (["sent", "delivered", "read", "failed", "accepted"].includes(value)) return value;
  if (value.includes("fail") || value.includes("reject") || value.includes("undeliver")) return "failed";
  if (value.includes("deliver")) return "delivered";
  if (value.includes("read")) return "read";
  if (value.includes("sent")) return "sent";
  return null;
}

type Msg91WebhookBody = {
  requestId?: string;
  request_id?: string;
  messageId?: string;
  message_id?: string;
  uuid?: string;
  status?: string;
  eventName?: string;
  reason?: string;
  customerNumber?: string;
  customer_number?: string;
  mobile?: string;
  from?: string;
  text?: string;
  content?: string | { text?: string };
  direction?: string;
  type?: string;
};

/**
 * Handles MSG91 WhatsApp delivery updates and inbound STOP/opt-out replies.
 * Fails closed (503) if WHATSAPP_WEBHOOK_SECRET is unset.
 */
export async function action({ request }: { request: Request }) {
  const headers = noStoreHeaders();
  headers.set("content-type", "application/json");
  const authorized = isAuthorizedWebhook(request);
  if (authorized === "unconfigured") {
    return new Response(JSON.stringify({ error: "WHATSAPP_WEBHOOK_SECRET is not configured." }), { status: 503, headers });
  }
  if (!authorized) {
    return new Response(JSON.stringify({ error: "Unauthorized." }), { status: 401, headers });
  }

  const rawBody = await request.json().catch(() => null) as Msg91WebhookBody | Msg91WebhookBody[] | null;
  if (!rawBody) {
    return new Response(JSON.stringify({ error: "Invalid webhook payload." }), { status: 400, headers });
  }
  const events = Array.isArray(rawBody) ? rawBody : [rawBody];

  let statusUpdates = 0;
  let optOuts = 0;

  for (const event of events) {
    if (!event || typeof event !== "object") continue;

    // 1) Delivery status updates.
    const messageId = [event.messageId, event.message_id, event.requestId, event.request_id, event.uuid]
      .find((value): value is string => typeof value === "string" && value.trim().length > 0)
      ?.trim() ?? null;
    const deliveryStatus = normalizeDeliveryStatus(event.status ?? event.eventName);
    if (messageId && deliveryStatus) {
      const updated = await prisma.cartRecoveryReminder.updateMany({
        where: { providerMessageId: messageId },
        data: {
          deliveryStatus,
          ...(deliveryStatus === "failed"
            ? {
                status: "failed",
                failedAt: new Date(),
                failureReason: (event.reason || "provider_delivery_failed").slice(0, 120),
              }
            : {}),
        },
      });
      statusUpdates += updated.count;
    }

    // 2) Inbound opt-out replies (e.g., STOP / UNSUBSCRIBE).
    const inboundText =
      typeof event.text === "string"
        ? event.text
        : typeof event.content === "string"
          ? event.content
          : typeof event.content?.text === "string"
            ? event.content.text
            : "";
    const isInbound = !event.direction || event.direction.toLowerCase().includes("in");
    if (isInbound && isWhatsappOptOutMessage(inboundText)) {
      const rawPhone = event.customerNumber || event.customer_number || event.mobile || event.from || "";
      const phone = rawPhone ? normalizePhone(rawPhone.startsWith("+") ? rawPhone : `+${rawPhone}`, "IN")?.e164 ?? null : null;
      if (phone) {
        const customer = await prisma.identityCustomer.findUnique({ where: { phone }, select: { id: true } });
        if (customer) {
          await getIdentityService().updateMarketingConsent(customer.id, false);
          await prisma.cartRecoveryReminder.updateMany({
            where: {
              cart: { customerId: customer.id },
              status: { in: ["pending", "awaiting_eligibility"] },
            },
            data: { status: "cancelled", cancelledAt: new Date(), cancelReason: "whatsapp_opt_out" },
          });
          optOuts += 1;
        }
      }
    }
  }

  return new Response(JSON.stringify({ ok: true, statusUpdates, optOuts }), { status: 200, headers });
}
