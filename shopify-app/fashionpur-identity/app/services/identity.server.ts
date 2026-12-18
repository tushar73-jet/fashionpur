import crypto from "node:crypto";
import { parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js";
import type { OtpProvider } from "./otp.server";

export type ConsentSource = "otp-login" | "cart-exit-popup" | "profile";

// Keep this text and version together. The server, rather than a browser-supplied
// value, is the source of truth for the evidence written after OTP verification.
export const LOGIN_WHATSAPP_NOTICE = "By continuing, you agree to receive Fashionpur cart reminders and offers on WhatsApp. You can opt out anytime.";
export const LOGIN_WHATSAPP_CONSENT_VERSION = "2026-12-18-login-whatsapp-notice-v1";

export type ConsentEvidence = {
  optedInAt: Date;
  source: ConsentSource;
  policyVersion: string;
  consentText?: string | null;
};

export type CustomerBagLine = {
  title: string;
  quantity: number;
  unitPrice: number | null;
  imageUrl: string | null;
};

export type CustomerBagSummary = {
  currencyCode: string | null;
  totalAmount: number | null;
  itemCount: number;
  lastActivityAt: Date;
  items: CustomerBagLine[];
};

export type CustomerOrderSummary = {
  id: string;
  shopifyOrderId: string;
  orderName: string;
  financialStatus: string | null;
  fulfillmentStatus: string | null;
  trackingUrl: string | null;
  totalAmount: number | null;
  currencyCode: string | null;
  orderedAt: Date;
};

export type CustomerAddressRecord = {
  id: string;
  shopifyAddressId: string | null;
  recipientName: string;
  phone: string | null;
  address1: string;
  address2: string | null;
  city: string;
  province: string | null;
  postalCode: string;
  countryCode: string;
  isDefault: boolean;
};

export type CustomerAddressInput = {
  id?: string | null;
  recipientName: string;
  phone?: string | null;
  address1: string;
  address2?: string | null;
  city: string;
  province?: string | null;
  postalCode: string;
  countryCode: string;
  isDefault?: boolean;
};

export type CustomerIdentity = {
  id: string;
  phone: string;
  countryCode: string | null;
  dialingCode: string | null;
  locale: string | null;
  name: string | null;
  email: string | null;
  shopifyCustomerId: string | null;
  verifiedAt: Date;
  marketingConsent: ConsentEvidence | null;
};

export interface IdentityGateway {
  startOtp(phoneInput: string, ip: string): Promise<{ requestId: string; expiresAt: Date }>;
  verifyOtp(phoneInput: string, requestId: string, code: string, consent: boolean, locale?: string | null): Promise<CustomerIdentity>;
  completeVerifiedPhone(phoneInput: string, consent: boolean, locale?: string | null, consentSource?: "otp-login" | "cart-exit-popup"): Promise<CustomerIdentity>;
  createSession(identityId: string): Promise<{ token: string; csrfToken: string; expiresAt: Date }>;
  createLoginHandoff(identityId: string, returnPath: string): Promise<{ code: string; expiresAt: Date }>;
  consumeLoginHandoff(code: string): Promise<{ session: { token: string; csrfToken: string; expiresAt: Date }; returnPath: string }>;
  getSession(token: string | null): Promise<{ identity: CustomerIdentity; csrfToken: string } | null>;
  destroySession(token: string | null): Promise<void>;
  updateProfile(identityId: string, profile: { name?: string; email?: string }): Promise<CustomerIdentity>;
  updateMarketingConsent(identityId: string, optedIn: boolean): Promise<CustomerIdentity>;
  claimCart(identityId: string, cartToken: string | null, claimSecret: string | null): Promise<void>;
  getActiveBag(identityId: string): Promise<CustomerBagSummary | null>;
  setShopifyCustomerId(identityId: string, shopifyCustomerId: string): Promise<void>;
  getOrders(identityId: string): Promise<CustomerOrderSummary[]>;
  getAddresses(identityId: string): Promise<CustomerAddressRecord[]>;
  saveAddress(identityId: string, input: CustomerAddressInput): Promise<CustomerAddressRecord>;
  deleteAddress(identityId: string, addressId: string): Promise<void>;
  setDefaultAddress(identityId: string, addressId: string): Promise<void>;
  upsertSyncedOrders(identityId: string, orders: Array<Omit<CustomerOrderSummary, "id">>): Promise<void>;
  upsertSyncedAddresses(identityId: string, addresses: Array<Omit<CustomerAddressRecord, "id">>): Promise<void>;
}

type OtpChallenge = {
  requestId: string;
  phone: string;
  expiresAt: Date;
  consumed: boolean;
};

type StoredSession = { identityId: string; csrfToken: string; expiresAt: Date };
type StoredHandoff = { identityId: string; returnPath: string; expiresAt: Date; consumed: boolean };
type RateLimit = { count: number; resetAt: number };

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const OTP_WINDOW_MS = 15 * 60 * 1000;
const MAX_OTP_SENDS_PER_WINDOW = 3;
const HANDOFF_TTL_MS = 2 * 60 * 1000;

export function normalizePhone(input: string, country?: string | null): { e164: string; countryCode: string; dialingCode: string } | null {
  const parsed = parsePhoneNumberFromString(input.trim(), country ? country.toUpperCase() as CountryCode : undefined);
  if (!parsed?.isValid() || !parsed.country) return null;
  return { e164: parsed.number, countryCode: parsed.country, dialingCode: `+${parsed.countryCallingCode}` };
}

export function validateAddressInput(input: CustomerAddressInput) {
  const recipientName = input.recipientName.trim().slice(0, 120);
  const address1 = input.address1.trim().slice(0, 200);
  const address2 = input.address2?.trim().slice(0, 200) || null;
  const city = input.city.trim().slice(0, 100);
  const province = input.province?.trim().slice(0, 100) || null;
  const postalCode = input.postalCode.trim().slice(0, 20);
  const countryCode = input.countryCode.trim().toUpperCase().slice(0, 2);
  const phoneRaw = input.phone?.trim() || "";
  if (!recipientName || !address1 || !city || !postalCode) {
    throw new Error("Recipient name, street address, city, and postal code are required.");
  }
  if (!/^[A-Z]{2}$/.test(countryCode)) {
    throw new Error("Enter a valid 2-letter country code (for example IN).");
  }
  let phone: string | null = null;
  if (phoneRaw) {
    const normalized = normalizePhone(phoneRaw, countryCode);
    if (!normalized) throw new Error("Enter a valid delivery mobile number.");
    phone = normalized.e164;
  }
  return {
    recipientName,
    phone,
    address1,
    address2,
    city,
    province,
    postalCode,
    countryCode,
    isDefault: Boolean(input.isDefault),
  };
}

function sha256(value: string) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function randomToken() {
  return crypto.randomBytes(32).toString("base64url");
}

/** In-memory repository used until Phase 2 adds Postgres/Prisma persistence. */
export class IdentityService implements IdentityGateway {
  private readonly identitiesByPhone = new Map<string, CustomerIdentity>();
  private readonly identitiesById = new Map<string, CustomerIdentity>();
  private readonly challenges = new Map<string, OtpChallenge>();
  private readonly sessions = new Map<string, StoredSession>();
  private readonly handoffs = new Map<string, StoredHandoff>();
  private readonly rateLimits = new Map<string, RateLimit>();
  private readonly withdrawnMarketingConsent = new Set<string>();

  constructor(private readonly otpProvider: OtpProvider) {}

  async startOtp(phoneInput: string, ip: string): Promise<{ requestId: string; expiresAt: Date }> {
    const phone = normalizePhone(phoneInput);
    if (!phone) throw new Error("Enter a valid international mobile number.");
    this.consumeRateLimit(`phone:${phone.e164}`);
    this.consumeRateLimit(`ip:${ip}`);
    const sent = await this.otpProvider.send(phone.e164);
    this.challenges.set(sent.requestId, { phone: phone.e164, requestId: sent.requestId, expiresAt: sent.expiresAt, consumed: false });
    return sent;
  }

  async verifyOtp(
    phoneInput: string,
    requestId: string,
    code: string,
    consent: boolean,
    locale?: string | null,
  ): Promise<CustomerIdentity> {
    const phone = normalizePhone(phoneInput);
    const challenge = this.challenges.get(requestId);
    if (!phone || !challenge || challenge.phone !== phone.e164 || challenge.consumed || challenge.expiresAt <= new Date()) {
      throw new Error("This verification request has expired. Please request a new code.");
    }
    const result = await this.otpProvider.verify(phone.e164, requestId, code);
    if (!result.verified) throw new Error("That verification code is invalid.");
    challenge.consumed = true;
    return this.completeVerifiedPhone(phone.e164, consent, locale);
  }

  async completeVerifiedPhone(
    phoneInput: string,
    consent: boolean,
    locale?: string | null,
    consentSource: "otp-login" | "cart-exit-popup" = "otp-login",
  ): Promise<CustomerIdentity> {
    const phone = normalizePhone(phoneInput.trim().startsWith("+") ? phoneInput : `+${phoneInput}`);
    if (!phone) throw new Error("The verified mobile number is invalid.");
    let identity = this.identitiesByPhone.get(phone.e164);
    if (!identity) {
      identity = { id: crypto.randomUUID(), phone: phone.e164, countryCode: phone.countryCode, dialingCode: phone.dialingCode, locale: locale?.slice(0, 35) || null, name: null, email: null, shopifyCustomerId: null, verifiedAt: new Date(), marketingConsent: null };
    }
    identity.verifiedAt = new Date();
    if (locale?.trim()) identity.locale = locale.trim().slice(0, 35);
    // A previously withdrawn preference is never revived by a later login.
    if (consent && !this.withdrawnMarketingConsent.has(identity.id)) {
      identity.marketingConsent = {
        optedInAt: new Date(),
        source: consentSource === "cart-exit-popup" ? "cart-exit-popup" : "otp-login",
        policyVersion: LOGIN_WHATSAPP_CONSENT_VERSION,
        consentText: LOGIN_WHATSAPP_NOTICE,
      };
    }
    this.identitiesByPhone.set(phone.e164, identity);
    this.identitiesById.set(identity.id, identity);
    return identity;
  }

  async createSession(identityId: string): Promise<{ token: string; csrfToken: string; expiresAt: Date }> {
    const token = randomToken();
    const csrfToken = randomToken();
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    this.sessions.set(sha256(token), { identityId, csrfToken, expiresAt });
    return { token, csrfToken, expiresAt };
  }

  async createLoginHandoff(identityId: string, returnPath: string) {
    if (!this.identitiesById.has(identityId)) throw new Error("Profile was not found.");
    const code = randomToken();
    const expiresAt = new Date(Date.now() + HANDOFF_TTL_MS);
    this.handoffs.set(sha256(code), { identityId, returnPath, expiresAt, consumed: false });
    return { code, expiresAt };
  }

  async consumeLoginHandoff(code: string) {
    const handoff = this.handoffs.get(sha256(code));
    if (!handoff || handoff.consumed || handoff.expiresAt <= new Date()) throw new Error("This login link has expired or already used. Please sign in again.");
    handoff.consumed = true;
    return { session: await this.createSession(handoff.identityId), returnPath: handoff.returnPath };
  }

  async getSession(token: string | null): Promise<{ identity: CustomerIdentity; csrfToken: string } | null> {
    if (!token) return null;
    const session = this.sessions.get(sha256(token));
    if (!session || session.expiresAt <= new Date()) return null;
    const identity = this.identitiesById.get(session.identityId);
    return identity ? { identity, csrfToken: session.csrfToken } : null;
  }

  async destroySession(token: string | null) {
    if (token) this.sessions.delete(sha256(token));
  }

  async updateProfile(identityId: string, profile: { name?: string; email?: string }) {
    const identity = this.identitiesById.get(identityId);
    if (!identity) throw new Error("Profile was not found.");
    if (profile.name !== undefined) identity.name = profile.name.trim().slice(0, 120) || null;
    if (profile.email !== undefined) {
      const email = profile.email.trim().toLowerCase();
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("Enter a valid email address.");
      identity.email = email || null;
    }
    return identity;
  }

  async updateMarketingConsent(identityId: string, optedIn: boolean) {
    const identity = this.identitiesById.get(identityId);
    if (!identity) throw new Error("Profile was not found.");
    if (optedIn) {
      this.withdrawnMarketingConsent.delete(identity.id);
      identity.marketingConsent = { optedInAt: new Date(), source: "profile", policyVersion: "2026-11-19", consentText: "Receive Fashionpur offers & restocks on WhatsApp" };
    } else {
      this.withdrawnMarketingConsent.add(identity.id);
      identity.marketingConsent = null;
    }
    return identity;
  }

  private readonly carts = new Map<string, { customerId: string | null; claimSecretHash: string; summary: CustomerBagSummary; status: "active" | "cleared" }>();

  upsertTestCart(cartToken: string, claimSecret: string, summary: CustomerBagSummary, status: "active" | "cleared" = "active") {
    this.carts.set(cartToken, { customerId: null, claimSecretHash: sha256(claimSecret), summary, status });
  }

  async claimCart(identityId: string, cartToken: string | null, claimSecret: string | null) {
    if (!cartToken || !claimSecret || claimSecret.length < 32) return;
    const existing = this.carts.get(cartToken);
    if (!existing || existing.status !== "active") return;
    if (existing.claimSecretHash !== sha256(claimSecret)) return;
    existing.customerId = identityId;
  }

  async getActiveBag(identityId: string): Promise<CustomerBagSummary | null> {
    let latest: CustomerBagSummary | null = null;
    for (const entry of this.carts.values()) {
      if (entry.customerId === identityId && entry.status === "active" && entry.summary.items.length > 0) {
        if (!latest || entry.summary.lastActivityAt > latest.lastActivityAt) latest = entry.summary;
      }
    }
    return latest;
  }

  private readonly ordersByCustomer = new Map<string, CustomerOrderSummary[]>();
  private readonly addressesByCustomer = new Map<string, CustomerAddressRecord[]>();

  async setShopifyCustomerId(identityId: string, shopifyCustomerId: string) {
    const identity = this.identitiesById.get(identityId);
    if (identity) identity.shopifyCustomerId = shopifyCustomerId;
  }

  async getOrders(identityId: string) {
    return [...(this.ordersByCustomer.get(identityId) ?? [])].sort((a, b) => b.orderedAt.getTime() - a.orderedAt.getTime());
  }

  async getAddresses(identityId: string) {
    return [...(this.addressesByCustomer.get(identityId) ?? [])].sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  }

  async saveAddress(identityId: string, input: CustomerAddressInput): Promise<CustomerAddressRecord> {
    if (!this.identitiesById.has(identityId)) throw new Error("Profile was not found.");
    const normalized = validateAddressInput(input);
    const list = this.addressesByCustomer.get(identityId) ?? [];
    if (normalized.isDefault || list.length === 0) {
      for (const entry of list) entry.isDefault = false;
      normalized.isDefault = true;
    }
    if (input.id) {
      const existing = list.find((item) => item.id === input.id);
      if (!existing) throw new Error("Address was not found.");
      Object.assign(existing, normalized);
      this.addressesByCustomer.set(identityId, list);
      return existing;
    }
    const created: CustomerAddressRecord = { id: crypto.randomUUID(), shopifyAddressId: null, ...normalized };
    list.push(created);
    this.addressesByCustomer.set(identityId, list);
    return created;
  }

  async deleteAddress(identityId: string, addressId: string) {
    const list = this.addressesByCustomer.get(identityId) ?? [];
    this.addressesByCustomer.set(identityId, list.filter((item) => item.id !== addressId));
  }

  async setDefaultAddress(identityId: string, addressId: string) {
    const list = this.addressesByCustomer.get(identityId) ?? [];
    const target = list.find((item) => item.id === addressId);
    if (!target) throw new Error("Address was not found.");
    for (const entry of list) entry.isDefault = entry.id === addressId;
  }

  async upsertSyncedOrders(identityId: string, orders: Array<Omit<CustomerOrderSummary, "id">>) {
    const existing = this.ordersByCustomer.get(identityId) ?? [];
    for (const order of orders) {
      const match = existing.find((item) => item.shopifyOrderId === order.shopifyOrderId);
      if (match) Object.assign(match, order);
      else existing.push({ id: crypto.randomUUID(), ...order });
    }
    this.ordersByCustomer.set(identityId, existing);
  }

  async upsertSyncedAddresses(identityId: string, addresses: Array<Omit<CustomerAddressRecord, "id">>) {
    const existing = this.addressesByCustomer.get(identityId) ?? [];
    for (const addr of addresses) {
      const match = addr.shopifyAddressId ? existing.find((item) => item.shopifyAddressId === addr.shopifyAddressId) : null;
      if (match) Object.assign(match, addr);
      else existing.push({ id: crypto.randomUUID(), ...addr });
    }
    this.addressesByCustomer.set(identityId, existing);
  }

  private consumeRateLimit(key: string) {
    const now = Date.now();
    const existing = this.rateLimits.get(key);
    const limit = !existing || existing.resetAt <= now ? { count: 0, resetAt: now + OTP_WINDOW_MS } : existing;
    if (limit.count >= MAX_OTP_SENDS_PER_WINDOW) throw new Error("Too many codes requested. Please try again later.");
    limit.count += 1;
    this.rateLimits.set(key, limit);
  }
}
