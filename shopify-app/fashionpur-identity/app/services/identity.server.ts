import crypto from "node:crypto";
import { parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js";
import type { OtpProvider } from "./otp.server";

export type ConsentSource = "otp-login" | "cart-exit-popup" | "profile";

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

export type CustomerIdentity = {
  id: string;
  phone: string;
  countryCode: string | null;
  dialingCode: string | null;
  locale: string | null;
  name: string | null;
  email: string | null;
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
      identity = { id: crypto.randomUUID(), phone: phone.e164, countryCode: phone.countryCode, dialingCode: phone.dialingCode, locale: locale?.slice(0, 35) || null, name: null, email: null, verifiedAt: new Date(), marketingConsent: null };
    }
    identity.verifiedAt = new Date();
    if (locale?.trim()) identity.locale = locale.trim().slice(0, 35);
    if (consent) {
      identity.marketingConsent = {
        optedInAt: new Date(),
        source: consentSource === "cart-exit-popup" ? "cart-exit-popup" : "otp-login",
        policyVersion: "2026-11-19",
        consentText: "Receive offers and updates on WhatsApp",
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
    identity.marketingConsent = optedIn
      ? { optedInAt: new Date(), source: "profile", policyVersion: "2026-11-19", consentText: "Receive Fashionpur offers & restocks on WhatsApp" }
      : null;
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

  private consumeRateLimit(key: string) {
    const now = Date.now();
    const existing = this.rateLimits.get(key);
    const limit = !existing || existing.resetAt <= now ? { count: 0, resetAt: now + OTP_WINDOW_MS } : existing;
    if (limit.count >= MAX_OTP_SENDS_PER_WINDOW) throw new Error("Too many codes requested. Please try again later.");
    limit.count += 1;
    this.rateLimits.set(key, limit);
  }
}
