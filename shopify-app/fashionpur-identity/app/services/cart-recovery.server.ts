import crypto from "node:crypto";
import prisma from "../db.server";
import { normalizePhone } from "./identity.server";
import { getMsg91WhatsappConfig, sendMsg91WhatsappTemplate, type Msg91WhatsappConfig } from "./msg91-whatsapp.server";

export type RecoverySettings = {
  enabled: boolean;
  abandonDelayMinutes: number;
  abandonMaxAgeHours: number;
  cooldownHours: number;
  batchSize: number;
  allowlist: Set<string> | null;
};

export type ConsentSnapshot = {
  status: string;
  capturedAt: Date;
  withdrawnAt: Date | null;
};

export type EligibilityInput = {
  kind: string;
  cartStatus: string;
  recoveredAt: Date | null;
  lineCount: number;
  removedLineCount: number;
  hasCustomer: boolean;
  customerPhone: string | null;
  hasSubsequentOrder: boolean;
  consents: ConsentSnapshot[];
  hasRecentSentReminder: boolean;
  allowlist: Set<string> | null;
  hasTemplateForKind: boolean;
};

export type EligibilityDecision =
  | { action: "send" }
  | { action: "cancel"; reason: string }
  | { action: "skip"; reason: string };

export type RecoveryRunSummary = {
  enabled: boolean;
  configured: boolean;
  discovered: number;
  sent: number;
  failed: number;
  cancelled: number;
  skipped: number;
};

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

export function getRecoverySettings(env: NodeJS.ProcessEnv = process.env): RecoverySettings {
  const allowRaw = env.WHATSAPP_TEST_ALLOWLIST?.trim() || "";
  const allowlist = allowRaw
    ? new Set(
        allowRaw
          .split(",")
          .map((item) => normalizePhone(item.trim(), "IN")?.e164 ?? null)
          .filter((value): value is string => Boolean(value)),
      )
    : null;
  return {
    enabled: env.WHATSAPP_RECOVERY_ENABLED === "true",
    abandonDelayMinutes: clampInt(env.CART_ABANDON_DELAY_MINUTES, 30, 1, 1440),
    abandonMaxAgeHours: clampInt(env.CART_ABANDON_MAX_AGE_HOURS, 48, 1, 168),
    cooldownHours: clampInt(env.CART_RECOVERY_COOLDOWN_HOURS, 24, 1, 168),
    batchSize: clampInt(env.CART_RECOVERY_BATCH_SIZE, 25, 1, 100),
    allowlist,
  };
}

export function hasActiveWhatsappOptIn(consents: ConsentSnapshot[]): boolean {
  const latestWithdrawal = consents.reduce<Date | null>(
    (latest, item) => (!item.withdrawnAt || (latest && latest >= item.withdrawnAt) ? latest : item.withdrawnAt),
    null,
  );
  return consents.some(
    (item) =>
      item.status === "opted_in" &&
      !item.withdrawnAt &&
      (!latestWithdrawal || item.capturedAt > latestWithdrawal),
  );
}

export function evaluateReminderEligibility(input: EligibilityInput): EligibilityDecision {
  if (!input.hasTemplateForKind) return { action: "skip", reason: "template_not_configured" };
  if (!input.hasCustomer || !input.customerPhone) return { action: "skip", reason: "no_verified_customer" };
  if (input.recoveredAt || input.cartStatus === "converted") return { action: "cancel", reason: "order_completed" };
  if (input.hasSubsequentOrder) return { action: "cancel", reason: "order_completed" };
  if (input.kind === "abandoned_cart") {
    if (input.cartStatus !== "active") return { action: "cancel", reason: "cart_no_longer_active" };
    if (input.lineCount <= 0) return { action: "cancel", reason: "cart_empty" };
  } else if (input.kind === "cart_changed" && input.removedLineCount <= 0) {
    return { action: "cancel", reason: "no_removed_lines" };
  }
  if (!hasActiveWhatsappOptIn(input.consents)) return { action: "cancel", reason: "no_whatsapp_opt_in" };
  if (input.hasRecentSentReminder) return { action: "cancel", reason: "cooldown_active" };
  if (input.allowlist && !input.allowlist.has(input.customerPhone)) {
    return { action: "skip", reason: "not_in_allowlist" };
  }
  return { action: "send" };
}

export function formatCartTotal(amount: number | null, currencyCode: string | null): string {
  if (amount == null || !Number.isFinite(amount) || amount <= 0) return "your bag";
  const rounded = Math.round(amount);
  const currency = (currencyCode || "INR").toUpperCase();
  return currency === "INR" ? `₹${rounded.toLocaleString("en-IN")}` : `${currency} ${rounded}`;
}

export function summarizeLineTitles(titles: string[]): string {
  const clean = titles.map((t) => t.trim()).filter(Boolean);
  if (!clean.length) return "your selected items";
  if (clean.length === 1) return clean[0].slice(0, 100);
  return `${clean[0].slice(0, 75)} + ${clean.length - 1} more`;
}

export function firstNameOrFallback(name: string | null): string {
  const first = name?.trim().split(/\s+/)[0] || "";
  return first ? first.slice(0, 40) : "there";
}

function templateForKind(config: Msg91WhatsappConfig, kind: string): string | null {
  if (kind === "abandoned_cart") return config.cartTemplateName;
  if (kind === "cart_changed") return config.removedTemplateName;
  return null;
}

/**
 * Discovers newly abandoned active carts, enforces consent/order/cooldown guards,
 * claims each reminder atomically, and dispatches through MSG91 WhatsApp API.
 */
export async function runCartRecoveryBatch(options?: {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: Date;
}): Promise<RecoveryRunSummary> {
  const env = options?.env ?? process.env;
  const fetchImpl = options?.fetchImpl ?? fetch;
  const now = options?.now ?? new Date();
  const settings = getRecoverySettings(env);
  const whatsappConfig = getMsg91WhatsappConfig(env);

  if (!settings.enabled || !whatsappConfig) {
    return {
      enabled: settings.enabled,
      configured: Boolean(whatsappConfig),
      discovered: 0,
      sent: 0,
      failed: 0,
      cancelled: 0,
      skipped: 0,
    };
  }

  const idleCutoff = new Date(now.getTime() - settings.abandonDelayMinutes * 60_000);
  const oldestAllowed = new Date(now.getTime() - settings.abandonMaxAgeHours * 60 * 60_000);
  const cooldownCutoff = new Date(now.getTime() - settings.cooldownHours * 60 * 60_000);

  // 1) Enqueue active abandoned carts for verified customers.
  const idleCarts = await prisma.customerCart.findMany({
    where: {
      status: "active",
      customerId: { not: null },
      recoveredAt: null,
      lastActivityAt: { lte: idleCutoff, gte: oldestAllowed },
      lines: { some: {} },
    },
    select: { id: true },
    orderBy: { lastActivityAt: "asc" },
    take: settings.batchSize,
  });

  let discovered = 0;
  for (const cart of idleCarts) {
    const existing = await prisma.cartRecoveryReminder.findUnique({
      where: { cartId_kind: { cartId: cart.id, kind: "abandoned_cart" } },
      select: { id: true },
    });
    if (!existing) {
      await prisma.cartRecoveryReminder.create({
        data: {
          id: crypto.randomUUID(),
          cartId: cart.id,
          kind: "abandoned_cart",
          channel: "whatsapp",
          status: "pending",
          scheduledFor: now,
        },
      });
      discovered += 1;
    }
  }

  // 2) Evaluate pending / awaiting_eligibility reminders.
  const candidates = await prisma.cartRecoveryReminder.findMany({
    where: {
      channel: "whatsapp",
      status: { in: ["pending", "awaiting_eligibility"] },
      createdAt: { gte: oldestAllowed },
    },
    include: {
      cart: {
        include: {
          lines: { orderBy: { updatedAt: "desc" } },
          removedLines: { orderBy: { removedAt: "desc" }, take: 5 },
          customer: {
            include: {
              consents: {
                where: { channel: "whatsapp" },
                orderBy: { capturedAt: "desc" },
              },
              orders: {
                orderBy: { orderedAt: "desc" },
                take: 5,
              },
            },
          },
        },
      },
    },
    orderBy: { createdAt: "asc" },
    take: settings.batchSize,
  });

  let sent = 0;
  let failed = 0;
  let cancelled = 0;
  let skipped = 0;

  for (const reminder of candidates) {
    const cart = reminder.cart;
    const customer = cart.customer;
    const templateName = templateForKind(whatsappConfig, reminder.kind);

    const hasSubsequentOrder = Boolean(
      customer?.orders.some((order) => order.orderedAt >= cart.createdAt),
    );
    const recentSentCount = customer
      ? await prisma.cartRecoveryReminder.count({
          where: {
            id: { not: reminder.id },
            status: "sent",
            sentAt: { gte: cooldownCutoff },
            cart: { customerId: customer.id },
          },
        })
      : 0;

    const decision = evaluateReminderEligibility({
      kind: reminder.kind,
      cartStatus: cart.status,
      recoveredAt: cart.recoveredAt,
      lineCount: cart.lines.length,
      removedLineCount: cart.removedLines.length,
      hasCustomer: Boolean(customer),
      customerPhone: customer?.phone ?? null,
      hasSubsequentOrder,
      consents: customer?.consents ?? [],
      hasRecentSentReminder: recentSentCount > 0,
      allowlist: settings.allowlist,
      hasTemplateForKind: Boolean(templateName),
    });

    if (decision.action === "cancel") {
      await prisma.cartRecoveryReminder.updateMany({
        where: { id: reminder.id, status: { in: ["pending", "awaiting_eligibility"] } },
        data: { status: "cancelled", cancelledAt: now, cancelReason: decision.reason },
      });
      cancelled += 1;
      continue;
    }
    if (decision.action === "skip" || !customer || !templateName) {
      skipped += 1;
      continue;
    }

    // 3) Atomic lock to prevent double-sends from overlapping invocations.
    const claimed = await prisma.cartRecoveryReminder.updateMany({
      where: { id: reminder.id, status: { in: ["pending", "awaiting_eligibility"] } },
      data: {
        status: "sending",
        templateName,
        attemptCount: { increment: 1 },
      },
    });
    if (claimed.count !== 1) {
      skipped += 1;
      continue;
    }

    const lineTitles =
      reminder.kind === "cart_changed"
        ? cart.removedLines.map((line) => line.title)
        : cart.lines.map((line) => line.title);
    const totalAmount = cart.totalAmount == null ? null : Number(cart.totalAmount);

    const dispatch = await sendMsg91WhatsappTemplate(
      whatsappConfig,
      {
        toPhoneE164: customer.phone,
        templateName,
        parameters: [
          firstNameOrFallback(customer.name),
          summarizeLineTitles(lineTitles),
          formatCartTotal(totalAmount, cart.currencyCode),
        ],
      },
      fetchImpl,
    );

    if (dispatch.ok) {
      await prisma.cartRecoveryReminder.update({
        where: { id: reminder.id },
        data: {
          status: "sent",
          deliveryStatus: "accepted",
          providerMessageId: dispatch.providerMessageId,
          sentAt: now,
          failureReason: null,
        },
      });
      sent += 1;
    } else {
      await prisma.cartRecoveryReminder.update({
        where: { id: reminder.id },
        data: {
          status: "failed",
          deliveryStatus: "failed",
          failedAt: now,
          failureReason: dispatch.reason,
        },
      });
      failed += 1;
    }
  }

  return {
    enabled: true,
    configured: true,
    discovered,
    sent,
    failed,
    cancelled,
    skipped,
  };
}
