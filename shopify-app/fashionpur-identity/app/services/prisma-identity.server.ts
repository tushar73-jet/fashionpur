import crypto from "node:crypto";
import type { Prisma } from "@prisma/client";
import prisma from "../db.server";
import { LOGIN_WHATSAPP_CONSENT_VERSION, LOGIN_WHATSAPP_NOTICE, type ConsentSource, type CustomerAddressInput, type CustomerAddressRecord, type CustomerBagSummary, type CustomerIdentity, type CustomerOrderSummary, type IdentityGateway } from "./identity.server";
import { normalizePhone, validateAddressInput } from "./identity.server";
import type { OtpProvider } from "./otp.server";

const TTL_MS = 30 * 24 * 60 * 60 * 1000;
const OTP_WINDOW_MS = 15 * 60 * 1000;
const MAX_SENDS = 3;
const HANDOFF_TTL_MS = 2 * 60 * 1000;
const hash = (value: string) => crypto.createHash("sha256").update(value).digest("hex");
const token = () => crypto.randomBytes(32).toString("base64url");

function normalizeConsentSource(source: string): ConsentSource {
  if (source === "profile") return "profile";
  if (source === "cart-exit-popup") return "cart-exit-popup";
  return "otp-login";
}

function toIdentity(customer: { id: string; phone: string; countryCode: string | null; dialingCode: string | null; locale: string | null; name: string | null; email: string | null; shopifyCustomerId?: string | null; verifiedAt: Date; consents?: { status: string; source: string; policyVersion: string; consentText?: string | null; capturedAt: Date; withdrawnAt: Date | null }[] }): CustomerIdentity {
  const latestWithdrawal = customer.consents?.reduce<Date | null>((latest, item) => !item.withdrawnAt || (latest && latest >= item.withdrawnAt) ? latest : item.withdrawnAt, null) ?? null;
  const active = customer.consents?.find((item) => item.status === "opted_in" && !item.withdrawnAt && (!latestWithdrawal || item.capturedAt > latestWithdrawal));
  return {
    id: customer.id,
    phone: customer.phone,
    countryCode: customer.countryCode,
    dialingCode: customer.dialingCode,
    locale: customer.locale,
    name: customer.name,
    email: customer.email,
    shopifyCustomerId: customer.shopifyCustomerId ?? null,
    verifiedAt: customer.verifiedAt,
    marketingConsent: active ? { optedInAt: active.capturedAt, source: normalizeConsentSource(active.source), policyVersion: active.policyVersion, consentText: active.consentText ?? null } : null,
  };
}

/** Persistent implementation used whenever DATABASE_URL is set. */
export class PrismaIdentityService implements IdentityGateway {
  private readonly limits = new Map<string, { count: number; resetAt: number }>();
  constructor(private readonly otpProvider: OtpProvider) {}

  async startOtp(phoneInput: string, ip: string) {
    const phone = normalizePhone(phoneInput);
    if (!phone) throw new Error("Enter a valid mobile number with country code.");
    this.limit(`phone:${phone.e164}`); this.limit(`ip:${ip}`);
    const sent = await this.otpProvider.send(phone.e164);
    await prisma.otpChallenge.upsert({ where: { requestId: sent.requestId }, create: { id: crypto.randomUUID(), requestId: sent.requestId, phone: phone.e164, expiresAt: sent.expiresAt }, update: { phone: phone.e164, expiresAt: sent.expiresAt, consumedAt: null } });
    return sent;
  }

  async verifyOtp(phoneInput: string, requestId: string, code: string, consent: boolean, locale?: string | null) {
    const phone = normalizePhone(phoneInput);
    const challenge = await prisma.otpChallenge.findUnique({ where: { requestId } });
    if (!phone || !challenge || challenge.phone !== phone.e164 || challenge.consumedAt || challenge.expiresAt <= new Date()) throw new Error("This verification request has expired. Please request a new code.");
    if (!(await this.otpProvider.verify(phone.e164, requestId, code)).verified) throw new Error("That verification code is invalid.");
    await prisma.otpChallenge.update({ where: { requestId }, data: { consumedAt: new Date() } });
    return this.completeVerifiedPhone(phone.e164, consent, locale);
  }

  async completeVerifiedPhone(
    phoneInput: string,
    consent: boolean,
    locale?: string | null,
    consentSource: "otp-login" | "cart-exit-popup" = "otp-login",
  ) {
    const phone = normalizePhone(phoneInput.trim().startsWith("+") ? phoneInput : `+${phoneInput}`);
    if (!phone) throw new Error("The verified mobile number is invalid.");
    const source = consentSource === "cart-exit-popup" ? "cart-exit-popup" : "otp-login";
    const customer = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const preferredLocale = locale?.trim().slice(0, 35) || null;
      const result = await tx.identityCustomer.upsert({ where: { phone: phone.e164 }, create: { id: crypto.randomUUID(), phone: phone.e164, countryCode: phone.countryCode, dialingCode: phone.dialingCode, locale: preferredLocale, verifiedAt: new Date() }, update: { verifiedAt: new Date(), countryCode: phone.countryCode, dialingCode: phone.dialingCode, ...(preferredLocale ? { locale: preferredLocale } : {}) } });
      const consents = await tx.marketingConsent.findMany({
        where: { customerId: result.id, channel: "whatsapp" },
        orderBy: { capturedAt: "desc" },
      });
      const latestWithdrawal = consents.reduce<Date | null>((latest, item) => !item.withdrawnAt || (latest && latest >= item.withdrawnAt) ? latest : item.withdrawnAt, null);
      const activeConsent = consents.find((item) => item.status === "opted_in" && !item.withdrawnAt && (!latestWithdrawal || item.capturedAt > latestWithdrawal));
      // A successful OTP always leaves an audit event for the login notice. A
      // previous opt-out remains authoritative; its event is not turned back
      // into an opt-in simply because the customer logged in again.
      if (consent) {
        await tx.marketingConsent.create({
          data: {
            id: crypto.randomUUID(),
            customerId: result.id,
            channel: "whatsapp",
            status: activeConsent || latestWithdrawal ? "notice_presented" : "opted_in",
            source,
            policyVersion: LOGIN_WHATSAPP_CONSENT_VERSION,
            consentText: LOGIN_WHATSAPP_NOTICE,
          },
        });
      }
      return tx.identityCustomer.findUniqueOrThrow({ where: { id: result.id }, include: { consents: { orderBy: { capturedAt: "desc" } } } });
    });
    return toIdentity(customer);
  }

  async createSession(identityId: string) {
    const raw = token(), csrfToken = token(), expiresAt = new Date(Date.now() + TTL_MS);
    await prisma.identitySession.create({ data: { id: crypto.randomUUID(), tokenHash: hash(raw), csrfToken, expiresAt, customerId: identityId } });
    return { token: raw, csrfToken, expiresAt };
  }

  async createLoginHandoff(identityId: string, returnPath: string) {
    const raw = token();
    const expiresAt = new Date(Date.now() + HANDOFF_TTL_MS);
    await prisma.identityLoginHandoff.create({ data: { id: crypto.randomUUID(), codeHash: hash(raw), customerId: identityId, returnPath, expiresAt } });
    return { code: raw, expiresAt };
  }

  async consumeLoginHandoff(raw: string) {
    const codeHash = hash(raw);
    const handoff = await prisma.identityLoginHandoff.findUnique({ where: { codeHash } });
    if (!handoff || handoff.consumedAt || handoff.expiresAt <= new Date()) throw new Error("This login link has expired or already used. Please sign in again.");
    const consumed = await prisma.identityLoginHandoff.updateMany({ where: { id: handoff.id, consumedAt: null, expiresAt: { gt: new Date() } }, data: { consumedAt: new Date() } });
    if (consumed.count !== 1) throw new Error("This login link has expired or already used. Please sign in again.");
    return { session: await this.createSession(handoff.customerId), returnPath: handoff.returnPath };
  }

  async getSession(raw: string | null) {
    if (!raw) return null;
    const session = await prisma.identitySession.findUnique({
      where: { tokenHash: hash(raw) },
      include: { customer: { include: { consents: { orderBy: { capturedAt: "desc" } } } } },
    });
    if (!session || session.expiresAt <= new Date()) return null;
    return { identity: toIdentity(session.customer), csrfToken: session.csrfToken };
  }

  async destroySession(raw: string | null) { if (raw) await prisma.identitySession.deleteMany({ where: { tokenHash: hash(raw) } }); }

  async updateProfile(identityId: string, profile: { name?: string; email?: string }) {
    const name = profile.name?.trim().slice(0, 120) || null;
    const email = profile.email?.trim().toLowerCase() || null;
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("Enter a valid email address.");
    const customer = await prisma.identityCustomer.update({ where: { id: identityId }, data: { name, email }, include: { consents: { orderBy: { capturedAt: "desc" } } } });
    return toIdentity(customer);
  }

  async updateMarketingConsent(identityId: string, optedIn: boolean) {
    const customer = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      if (optedIn) {
        await tx.marketingConsent.create({
          data: {
            id: crypto.randomUUID(),
            customerId: identityId,
            channel: "whatsapp",
            status: "opted_in",
            source: "profile",
            policyVersion: "2026-11-19",
            consentText: "Receive Fashionpur offers & restocks on WhatsApp",
          },
        });
      } else {
        await tx.marketingConsent.updateMany({ where: { customerId: identityId, channel: "whatsapp", status: "opted_in", withdrawnAt: null }, data: { status: "withdrawn", withdrawnAt: new Date() } });
      }
      return tx.identityCustomer.findUniqueOrThrow({ where: { id: identityId }, include: { consents: { orderBy: { capturedAt: "desc" } } } });
    });
    return toIdentity(customer);
  }

  async claimCart(identityId: string, cartToken: string | null, claimSecret: string | null) {
    if (cartToken && claimSecret && claimSecret.length >= 32) {
      await prisma.customerCart.updateMany({
        where: { shopifyCartToken: cartToken, claimSecretHash: hash(claimSecret), status: "active" },
        data: { customerId: identityId },
      });
    }
  }

  async getActiveBag(identityId: string): Promise<CustomerBagSummary | null> {
    const cart = await prisma.customerCart.findFirst({
      where: { customerId: identityId, status: "active" },
      orderBy: { lastActivityAt: "desc" },
      include: { lines: { orderBy: { updatedAt: "desc" } } },
    });
    if (!cart || cart.lines.length === 0) return null;
    const items = cart.lines.map((line) => ({
      title: line.title,
      quantity: line.quantity,
      unitPrice: line.unitPrice == null ? null : Number(line.unitPrice),
      imageUrl: line.imageUrl ?? null,
    }));
    return {
      currencyCode: cart.currencyCode ?? null,
      totalAmount: cart.totalAmount == null ? null : Number(cart.totalAmount),
      itemCount: items.reduce((sum, item) => sum + item.quantity, 0),
      lastActivityAt: cart.lastActivityAt,
      items,
    };
  }

  async setShopifyCustomerId(identityId: string, shopifyCustomerId: string) {
    await prisma.identityCustomer.update({ where: { id: identityId }, data: { shopifyCustomerId } });
  }

  async getOrders(identityId: string): Promise<CustomerOrderSummary[]> {
    const rows = await prisma.customerOrder.findMany({
      where: { customerId: identityId },
      orderBy: { orderedAt: "desc" },
      take: 25,
    });
    return rows.map((row) => ({
      id: row.id,
      shopifyOrderId: row.shopifyOrderId,
      orderName: row.orderName,
      financialStatus: row.financialStatus ?? null,
      fulfillmentStatus: row.fulfillmentStatus ?? null,
      trackingUrl: row.trackingUrl ?? null,
      totalAmount: row.totalAmount == null ? null : Number(row.totalAmount),
      currencyCode: row.currencyCode ?? null,
      orderedAt: row.orderedAt,
    }));
  }

  async getAddresses(identityId: string): Promise<CustomerAddressRecord[]> {
    const rows = await prisma.customerAddress.findMany({
      where: { customerId: identityId },
      orderBy: [{ isDefault: "desc" }, { updatedAt: "desc" }],
      take: 20,
    });
    return rows.map((row) => ({
      id: row.id,
      shopifyAddressId: row.shopifyAddressId ?? null,
      recipientName: row.recipientName,
      phone: row.phone ?? null,
      address1: row.address1,
      address2: row.address2 ?? null,
      city: row.city,
      province: row.province ?? null,
      postalCode: row.postalCode,
      countryCode: row.countryCode,
      isDefault: row.isDefault,
    }));
  }

  async saveAddress(identityId: string, input: CustomerAddressInput): Promise<CustomerAddressRecord> {
    const normalized = validateAddressInput(input);
    return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const count = await tx.customerAddress.count({ where: { customerId: identityId } });
      const makeDefault = normalized.isDefault || count === 0;
      if (makeDefault) {
        await tx.customerAddress.updateMany({ where: { customerId: identityId }, data: { isDefault: false } });
      }
      if (input.id) {
        const existing = await tx.customerAddress.findFirst({ where: { id: input.id, customerId: identityId } });
        if (!existing) throw new Error("Address was not found.");
        const updated = await tx.customerAddress.update({
          where: { id: existing.id },
          data: { ...normalized, isDefault: makeDefault || existing.isDefault },
        });
        return {
          id: updated.id,
          shopifyAddressId: updated.shopifyAddressId ?? null,
          recipientName: updated.recipientName,
          phone: updated.phone ?? null,
          address1: updated.address1,
          address2: updated.address2 ?? null,
          city: updated.city,
          province: updated.province ?? null,
          postalCode: updated.postalCode,
          countryCode: updated.countryCode,
          isDefault: updated.isDefault,
        };
      }
      const created = await tx.customerAddress.create({
        data: { id: crypto.randomUUID(), customerId: identityId, ...normalized, isDefault: makeDefault },
      });
      return {
        id: created.id,
        shopifyAddressId: created.shopifyAddressId ?? null,
        recipientName: created.recipientName,
        phone: created.phone ?? null,
        address1: created.address1,
        address2: created.address2 ?? null,
        city: created.city,
        province: created.province ?? null,
        postalCode: created.postalCode,
        countryCode: created.countryCode,
        isDefault: created.isDefault,
      };
    });
  }

  async deleteAddress(identityId: string, addressId: string) {
    await prisma.customerAddress.deleteMany({ where: { id: addressId, customerId: identityId } });
  }

  async setDefaultAddress(identityId: string, addressId: string) {
    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const target = await tx.customerAddress.findFirst({ where: { id: addressId, customerId: identityId } });
      if (!target) throw new Error("Address was not found.");
      await tx.customerAddress.updateMany({ where: { customerId: identityId }, data: { isDefault: false } });
      await tx.customerAddress.update({ where: { id: target.id }, data: { isDefault: true } });
    });
  }

  async upsertSyncedOrders(identityId: string, orders: Array<Omit<CustomerOrderSummary, "id">>) {
    for (const order of orders) {
      await prisma.customerOrder.upsert({
        where: { shopifyOrderId: order.shopifyOrderId },
        create: { id: crypto.randomUUID(), customerId: identityId, ...order },
        update: {
          orderName: order.orderName,
          financialStatus: order.financialStatus,
          fulfillmentStatus: order.fulfillmentStatus,
          trackingUrl: order.trackingUrl,
          totalAmount: order.totalAmount,
          currencyCode: order.currencyCode,
          orderedAt: order.orderedAt,
        },
      });
    }
  }

  async upsertSyncedAddresses(identityId: string, addresses: Array<Omit<CustomerAddressRecord, "id">>) {
    for (const addr of addresses) {
      if (!addr.shopifyAddressId) continue;
      await prisma.customerAddress.upsert({
        where: { shopifyAddressId: addr.shopifyAddressId },
        create: { id: crypto.randomUUID(), customerId: identityId, ...addr },
        update: {
          recipientName: addr.recipientName,
          phone: addr.phone,
          address1: addr.address1,
          address2: addr.address2,
          city: addr.city,
          province: addr.province,
          postalCode: addr.postalCode,
          countryCode: addr.countryCode,
          isDefault: addr.isDefault,
        },
      });
    }
  }

  private limit(key: string) { const now = Date.now(); const current = this.limits.get(key); const entry = !current || current.resetAt <= now ? { count: 0, resetAt: now + OTP_WINDOW_MS } : current; if (entry.count >= MAX_SENDS) throw new Error("Too many codes requested. Please try again later."); entry.count += 1; this.limits.set(key, entry); }
}
