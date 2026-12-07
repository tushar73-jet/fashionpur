import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { IdentityService, normalizePhone } from "../app/services/identity.server";
import { getOtpProvider, MockOtpProvider } from "../app/services/otp.server";
import { assertCsrf } from "../app/services/customer-session.server";
import { getMsg91WidgetConfig, verifyMsg91WidgetAccessToken } from "../app/services/msg91-widget.server";
import { extractMsg91WidgetAccessToken, retryChannelForWidget } from "../app/services/msg91-widget-contract";
import { isAllowedStorefrontOrigin, response as storefrontResponse } from "../app/services/storefront-api.server";
import { safeStorefrontReturnPath } from "../app/services/login-handoff.server";
import { otpCorrelationId, otpFailureCategory } from "../app/services/otp-diagnostics.server";
import { shopperOtpError } from "../app/services/otp-error.server";
import { getIdentityService } from "../app/services/identity-runtime.server";
import { action as profileAction, loader as profileLoader } from "../app/routes/account.profile";

async function popupStateContract() {
  const source = await readFile(new URL("../extensions/fashionpur-identity/assets/fashionpur-identity-popup-state.js", import.meta.url), "utf8");
  const context: Record<string, unknown> = {};
  context.window = context;
  context.globalThis = context;
  vm.runInNewContext(source, context);
  return context.FashionpurIdentityPopupState as {
    DEFAULT_OTP_LENGTH: number;
    extractProviderError(reason: unknown, fallback?: string): string;
    isOtpCode(value: string, length?: number): boolean;
    maskPhone(phone: string, dialingCode: string): string;
    resetVerification(): { stage: string; requestId: null; phone: null; resendUntil: 0; consent: false; error: null };
    shopperError(message: string): string;
  };
}

test("the popup contract uses a four-digit OTP and masks the verified mobile number", async () => {
  const popup = await popupStateContract();
  assert.equal(popup.DEFAULT_OTP_LENGTH, 4);
  assert.equal(popup.isOtpCode("4826"), true);
  assert.equal(popup.isOtpCode("48261"), false);
  assert.equal(popup.maskPhone("+919934456783", "+91"), "+91 ••••••6783");
});

test("changing a number discards the old OTP request and resend cooldown", async () => {
  const popup = await popupStateContract();
  const reset = popup.resetVerification();
  assert.equal(reset.stage, "number");
  assert.equal(reset.requestId, null);
  assert.equal(reset.phone, null);
  assert.equal(reset.resendUntil, 0);
  assert.equal(reset.consent, false);
  assert.equal(reset.error, null);
});

test("the popup contract never exposes raw provider errors to shoppers", async () => {
  const popup = await popupStateContract();
  assert.equal(popup.shopperError("OTP expired"), "That code is incorrect or has expired. Request a new code.");
  assert.equal(popup.shopperError("Invalid Captcha Token."), "Security check failed or expired. Please complete the check again.");
  assert.equal(popup.shopperError("Please complete the security check above before continuing."), "Please complete the security check above before continuing.");
  assert.equal(popup.shopperError("verification service timed out"), "The request took too long. Check for a message before trying again.");
  assert.equal(popup.shopperError("Retry limit reached"), "Too many code requests. Please wait a bit before trying again.");
  assert.equal(popup.shopperError("Invalid AuthKey"), "Verification is temporarily unavailable. Please try again later.");
  assert.equal(popup.shopperError("MSG91 upstream 500 authkey=secret"), "We couldn't verify your number. Please try again.");
});

test("provider error extraction handles MSG91 string, array, and nested data.errors shapes", async () => {
  const popup = await popupStateContract();
  assert.equal(popup.extractProviderError("Invalid Captcha Token."), "Invalid Captcha Token.");
  assert.equal(popup.extractProviderError(["Invalid OTP"]), "Invalid OTP");
  assert.equal(popup.extractProviderError({ data: { errors: ["Retry limit reached"] } }), "Retry limit reached");
  assert.equal(popup.extractProviderError({ data: { message: "OTP expired" } }), "OTP expired");
  assert.equal(popup.extractProviderError(null), "MSG91 could not process this request.");
});

test("the redesigned customer profile supports verified mobile, optional name/email, honest empty states, WhatsApp opt-out, bag, help, and CSRF logout", async () => {
  const profileSource = await readFile(new URL("../app/routes/account.profile.tsx", import.meta.url), "utf8");
  assert.match(profileSource, /Verified mobile/);
  assert.match(profileSource, /name="name"/);
  assert.match(profileSource, /name="email"/);
  assert.match(profileSource, /No synced orders available yet/);
  assert.match(profileSource, /No saved addresses synced yet/);
  assert.match(profileSource, /Shopping bag/);
  assert.match(profileSource, /WhatsApp updates/);
  assert.match(profileSource, /Continue shopping/);
  assert.match(profileSource, /Log out/);

  const previousProvider = process.env.OTP_PROVIDER;
  const previousDb = process.env.DATABASE_URL;
  process.env.OTP_PROVIDER = "mock";
  delete process.env.DATABASE_URL;
  const globalStore = globalThis as typeof globalThis & { fashionpurIdentity?: unknown };
  delete globalStore.fashionpurIdentity;

  try {
    const service = getIdentityService();
    const identity = await service.completeVerifiedPhone("+919934423623", true, "en-IN");
    service.getActiveBag = async () => ({
      currencyCode: "INR",
      totalAmount: 3499,
      itemCount: 1,
      lastActivityAt: new Date("2026-12-07T08:30:00Z"),
      items: [{ title: "Dusty Pink Saree &amp; Sequin Blouse", quantity: 1, unitPrice: 3499, imageUrl: "https://cdn.shopify.com/s/files/test.jpg" }],
    });
    const session = await service.createSession(identity.id);
    const cookie = `fashionpur_identity_dev=${encodeURIComponent(session.token)}`;

    await assert.rejects(
      () => profileLoader({ request: new Request("https://account-staging.fashionpur.com/account/profile") }),
      (err: unknown) => err instanceof Response && err.status === 401,
    );

    const loadRes = await profileLoader({
      request: new Request("https://account-staging.fashionpur.com/account/profile?return_to=%2Fcollections%2Fsarees&cart_token=secret-cart-token", {
        headers: { cookie },
      }),
    });
    assert.equal(loadRes.status, 200);
    assert.equal(loadRes.headers.get("cache-control"), "no-store, max-age=0");
    const rawJson = await loadRes.text();
    assert.doesNotMatch(rawJson, /secret-cart-token/);
    assert.doesNotMatch(rawJson, new RegExp(session.token));
    const loaded = JSON.parse(rawJson);
    assert.equal(loaded.profile.phone, "+919934423623");
    assert.equal(loaded.profile.marketingConsent.source, "otp-login");
    assert.equal(loaded.continueShoppingUrl, "https://www.fashionpur.com/collections/sarees");
    assert.equal(loaded.bag.itemCount, 1);
    assert.equal(loaded.bag.items[0].title, "Dusty Pink Saree & Sequin Blouse");

    // Rejects invalid CSRF
    const badCsrf = new FormData();
    badCsrf.set("intent", "profile");
    badCsrf.set("csrf", "wrong");
    await assert.rejects(
      () => profileAction({ request: new Request("https://account-staging.fashionpur.com/account/profile", { method: "POST", headers: { cookie }, body: badCsrf }) }),
      (err: unknown) => err instanceof Response && err.status === 403,
    );

    // Rejects invalid email cleanly with 400 inline error
    const badEmail = new FormData();
    badEmail.set("intent", "profile");
    badEmail.set("csrf", session.csrfToken);
    badEmail.set("name", "Ananya");
    badEmail.set("email", "not-an-email");
    const badEmailRes = await profileAction({
      request: new Request("https://account-staging.fashionpur.com/account/profile", { method: "POST", headers: { cookie }, body: badEmail }),
    });
    assert.equal(badEmailRes.status, 400);
    assert.match(await badEmailRes.text(), /Enter a valid email address/);

    // Saves valid name + email
    const saveProfile = new FormData();
    saveProfile.set("intent", "profile");
    saveProfile.set("csrf", session.csrfToken);
    saveProfile.set("name", "Ananya Sharma");
    saveProfile.set("email", "ananya@example.com");
    saveProfile.set("returnPath", "/collections/sarees");
    const saveRes = await profileAction({
      request: new Request("https://account-staging.fashionpur.com/account/profile", { method: "POST", headers: { cookie }, body: saveProfile }),
    });
    assert.equal(saveRes.status, 302);
    assert.equal(saveRes.headers.get("location"), "/account/profile?return_to=%2Fcollections%2Fsarees&saved=profile");
    const updated = await service.getSession(session.token);
    assert.equal(updated?.identity.name, "Ananya Sharma");
    assert.equal(updated?.identity.email, "ananya@example.com");

    // Opts out of WhatsApp consent
    const optOut = new FormData();
    optOut.set("intent", "consent");
    optOut.set("csrf", session.csrfToken);
    const optOutRes = await profileAction({
      request: new Request("https://account-staging.fashionpur.com/account/profile", { method: "POST", headers: { cookie }, body: optOut }),
    });
    assert.equal(optOutRes.status, 302);
    assert.equal((await service.getSession(session.token))?.identity.marketingConsent, null);

    // Logout destroys session and clears cookie
    const logoutForm = new FormData();
    logoutForm.set("intent", "logout");
    logoutForm.set("csrf", session.csrfToken);
    const logoutRes = await profileAction({
      request: new Request("https://account-staging.fashionpur.com/account/profile", { method: "POST", headers: { cookie }, body: logoutForm }),
    });
    assert.equal(logoutRes.status, 302);
    assert.equal(logoutRes.headers.get("location"), "/account/login");
    assert.equal(await service.getSession(session.token), null);
  } finally {
    delete globalStore.fashionpurIdentity;
    if (previousProvider === undefined) delete process.env.OTP_PROVIDER;
    else process.env.OTP_PROVIDER = previousProvider;
    if (previousDb === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDb;
  }
});

test("OTP routes return customer-safe errors without provider details", () => {
  assert.equal(shopperOtpError(new Error("MSG91 could not validate this OTP: authkey=secret")), "That code is incorrect or has expired. Request a new code.");
  assert.equal(shopperOtpError(new Error("database transaction failed")), "We couldn't complete your sign-in. Please try again.");
});

test("the staging app embed falls back to the dedicated account origin", async () => {
  const liquid = await readFile(new URL("../extensions/fashionpur-identity/blocks/identity-embed.liquid", import.meta.url), "utf8");
  assert.match(liquid, /data-account-url="\{\{ block\.settings\.account_url \| default: 'https:\/\/account-staging\.fashionpur\.com' \| escape \}\}"/);
  assert.match(liquid, /shop\.terms_of_service\.url/);
  assert.match(liquid, /shop\.privacy_policy\.url/);
});

test("the Shopify app callback uses the dedicated account origin", async () => {
  const config = await readFile(new URL("../shopify.app.toml", import.meta.url), "utf8");
  assert.match(config, /application_url = "https:\/\/account-staging\.fashionpur\.com"/);
  assert.match(config, /redirect_urls = \[ "https:\/\/account-staging\.fashionpur\.com\/auth\/callback" \]/);
});

test("the storefront extension owns Dawn desktop and mobile account links", async () => {
  const script = await readFile(new URL("../extensions/fashionpur-identity/assets/fashionpur-identity.js", import.meta.url), "utf8");
  assert.match(script, /#customer_login_link/);
  assert.match(script, /\.fp-mobile-nav a\[href\^='\/account'\]/);
  assert.match(script, /openAccountOrLogin/);
  assert.match(script, /https:\/\/verify\.msg91\.com\/otp-provider\.js/);
  assert.match(script, /account\/api\/otp\/widget-config/);
  assert.match(script, /account\/api\/otp\/widget-verify/);
  assert.match(script, /success: \(\) => \{\}/);
  assert.match(script, /failure: \(item\) => \{ widgetInitializationError/);
  assert.match(script, /needsInteractiveCaptcha/);
  assert.match(script, /isCaptchaVerified/);
  assert.match(script, /reinitWidget/);
  assert.match(script, /event\.target instanceof Element/);
  assert.match(script, /if \(!modal\.hidden\) return;/);
  assert.match(script, /cartClaimSecrets/);
  assert.match(script, /KeyboardEvent/);
});

test("OTP API routes answer browser CORS preflight requests", async () => {
  for (const path of ["account.api.otp.send.ts", "account.api.otp.verify.ts"]) {
    const route = await readFile(new URL(`../app/routes/${path}`, import.meta.url), "utf8");
    assert.match(route, /export async function loader/);
    assert.match(route, /request\.method === "OPTIONS"/);
  }
});

test("legacy OTP API routes reject unapproved storefront origins and keep errors shopper-safe", async () => {
  for (const path of ["account.api.otp.send.ts", "account.api.otp.verify.ts"]) {
    const route = await readFile(new URL(`../app/routes/${path}`, import.meta.url), "utf8");
    assert.match(route, /isAllowedStorefrontOrigin/);
    assert.match(route, /shopperOtpError/);
  }
});

test("storefront CORS accepts both Fashionpur production hostnames", () => {
  const previous = process.env.STOREFRONT_ORIGIN;
  process.env.STOREFRONT_ORIGIN = "https://www.fashionpur.com";
  try {
    const result = storefrontResponse(new Request("https://fashionpur.onrender.com/account/api/otp/widget-config", {
      headers: { origin: "https://fashionpur.com" },
    }), {});
    assert.equal(result.headers.get("access-control-allow-origin"), "https://fashionpur.com");
  } finally {
    if (previous === undefined) delete process.env.STOREFRONT_ORIGIN;
    else process.env.STOREFRONT_ORIGIN = previous;
  }
});

test("Widget endpoints only accept the configured storefront origin", () => {
  const previous = process.env.STOREFRONT_ORIGIN;
  process.env.STOREFRONT_ORIGIN = "https://fashionpur.com";
  try {
    assert.equal(isAllowedStorefrontOrigin(new Request("https://account.example/account/api/otp/widget-verify", { headers: { origin: "https://fashionpur.com" } })), true);
    assert.equal(isAllowedStorefrontOrigin(new Request("https://account.example/account/api/otp/widget-verify", { headers: { origin: "https://attacker.example" } })), false);
    assert.equal(isAllowedStorefrontOrigin(new Request("https://account.example/account/api/otp/widget-verify")), false);
  } finally {
    if (previous === undefined) delete process.env.STOREFRONT_ORIGIN;
    else process.env.STOREFRONT_ORIGIN = previous;
  }
});

test("MSG91 Widget configuration requires its SDK credentials instead of a SendOTP template", () => {
  const config = getMsg91WidgetConfig({
    OTP_PROVIDER: "msg91-widget",
    MSG91_WIDGET_ID: "widget-id",
    MSG91_WIDGET_TOKEN: "widget-token",
    MSG91_AUTH_KEY: "server-auth-key",
  });
  assert.deepEqual(config, { widgetId: "widget-id", tokenAuth: "widget-token" });
  assert.throws(() => getMsg91WidgetConfig({ OTP_PROVIDER: "msg91-widget", MSG91_WIDGET_ID: "widget-id" }), /MSG91_WIDGET_TOKEN/);
});

test("widget mode supports verified identities while rejecting legacy OTP endpoints", async () => {
  const provider = getOtpProvider({ OTP_PROVIDER: "msg91-widget", NODE_ENV: "production" });
  const service = new IdentityService(provider);
  const identity = await service.completeVerifiedPhone("+14165550123", false, null);
  const handoff = await service.createLoginHandoff(identity.id, "/cart");
  const completed = await service.consumeLoginHandoff(handoff.code);
  assert.ok(await service.getSession(completed.session.token));
  await assert.rejects(() => provider.send("+14165550123"), /storefront sign-in/);
  await assert.rejects(() => provider.verify("+14165550123", "request", "1234"), /storefront sign-in/);
});

test("MSG91 Widget access-token verification accepts only a provider-verified international phone", async () => {
  const requested: { url?: string; authkey?: string; body?: unknown } = {};
  const phone = await verifyMsg91WidgetAccessToken("verified-widget-token", {
    OTP_PROVIDER: "msg91-widget",
    MSG91_WIDGET_ID: "widget-id",
    MSG91_WIDGET_TOKEN: "widget-token",
    MSG91_AUTH_KEY: "server-auth-key",
  }, async (url, init) => {
    requested.url = String(url);
    requested.authkey = new Headers(init?.headers).get("authkey") ?? undefined;
    requested.body = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ type: "success", message: "14165550123" }), { status: 200 });
  });
  assert.equal(phone, "+14165550123");
  assert.match(requested.url ?? "", /^https:\/\/api\.msg91\.com\/api\/v5\/widget\/verifyAccessToken$/);
  assert.equal(requested.authkey, "server-auth-key");
  assert.deepEqual(requested.body, { "access-token": "verified-widget-token" });
});

test("MSG91 Widget logs a safe reason when the provider rejects an already-used access token", async () => {
  const warning = console.warn;
  const entries: unknown[][] = [];
  console.warn = (...args: unknown[]) => { entries.push(args); };
  try {
    await assert.rejects(
      () => verifyMsg91WidgetAccessToken("verified-widget-token", {
        OTP_PROVIDER: "msg91-widget",
        MSG91_WIDGET_ID: "widget-id",
        MSG91_WIDGET_TOKEN: "widget-token",
        MSG91_AUTH_KEY: "server-auth-key",
      }, async () => new Response(JSON.stringify({ type: "error", code: "418", message: "Access Token Already Verified" }), { status: 200 }), "otp-attempt"),
      /Access Token Already Verified/,
    );
    assert.deepEqual(entries, [["MSG91 Widget access-token validation failed", {
      correlationId: "otp-attempt",
      status: 200,
      type: "error",
      code: "418",
      reason: "access_token_already_verified",
    }]]);
  } finally {
    console.warn = warning;
  }
});

test("MSG91 Widget verification uses its access-token instead of the success message", () => {
  const accessToken = extractMsg91WidgetAccessToken({
    type: "success",
    message: "OTP verified successfully",
    "access-token": "eyJhbGciOiJub25lIn0.verified.payload",
  });
  assert.equal(accessToken, "eyJhbGciOiJub25lIn0.verified.payload");
  assert.equal(extractMsg91WidgetAccessToken({ type: "success", message: "OTP verified successfully" }), null);
});

test("MSG91 Widget retry uses null for default widgets and SMS channel 11 for custom SMS widgets", () => {
  assert.equal(retryChannelForWidget({ widgetType: { value: "1" } }), null);
  assert.equal(retryChannelForWidget({ widgetType: { value: "2" } }), "11");
});

test("normalizes supported global phone numbers to E.164", () => {
  const examples = [["+91 99344 56783", "+919934456783", "IN"], ["+971 50 123 4567", "+971501234567", "AE"], ["+966 50 123 4567", "+966501234567", "SA"], ["+44 7500 123456", "+447500123456", "GB"], ["+49 1512 3456789", "+4915123456789", "DE"], ["+33 6 12 34 56 78", "+33612345678", "FR"], ["+1 202 555 0123", "+12025550123", "US"], ["+1 416 555 0123", "+14165550123", "CA"]] as const;
  for (const [input, expected, country] of examples) { const result = normalizePhone(input); assert.equal(result?.e164, expected); assert.equal(result?.countryCode, country); }
  assert.equal(normalizePhone("+000000000"), null);
});

test("verified OTP creates an identity and only explicit consent opts in", async () => {
  const service = new IdentityService(new MockOtpProvider("123456"));
  const sent = await service.startOtp("+919934456783", "127.0.0.1");
  const identity = await service.verifyOtp("+919934456783", sent.requestId, "123456", false);
  assert.equal(identity.phone, "+919934456783");
  assert.equal(identity.marketingConsent, null);

  const sentAgain = await service.startOtp("+919934456783", "127.0.0.2");
  const optedIn = await service.verifyOtp("+919934456783", sentAgain.requestId, "123456", true);
  assert.equal(optedIn.marketingConsent?.source, "otp-login");
});

test("a provider-verified phone can create an identity without trusting a browser phone field", async () => {
  const service = new IdentityService(new MockOtpProvider("123456"));
  const identity = await service.completeVerifiedPhone("14165550123", true, "en-CA");
  assert.equal(identity.phone, "+14165550123");
  assert.equal(identity.countryCode, "CA");
  assert.equal(identity.marketingConsent?.source, "otp-login");
});

test("an invalid OTP cannot produce a session", async () => {
  const service = new IdentityService(new MockOtpProvider("123456"));
  const sent = await service.startOtp("+919934456783", "127.0.0.1");
  await assert.rejects(() => service.verifyOtp("+919934456783", sent.requestId, "999999", false), /invalid/);
  assert.equal(await service.getSession("never-issued"), null);
});

test("international formatting cannot create duplicate identities", async () => {
  const service = new IdentityService(new MockOtpProvider("123456"));
  const first = await service.startOtp("+1 416 555 0123", "127.0.0.1");
  const canadian = await service.verifyOtp("+1 416 555 0123", first.requestId, "123456", false);
  const second = await service.startOtp("+14165550123", "127.0.0.2");
  const sameCanadian = await service.verifyOtp("+14165550123", second.requestId, "123456", false);
  assert.equal(canadian.id, sameCanadian.id);
  assert.equal(sameCanadian.countryCode, "CA");
  assert.equal(sameCanadian.dialingCode, "+1");
});

test("sessions keep international customers isolated", async () => {
  const service = new IdentityService(new MockOtpProvider("123456"));
  const uaeRequest = await service.startOtp("+971501234567", "127.0.0.1");
  const uae = await service.verifyOtp("+971501234567", uaeRequest.requestId, "123456", false);
  const ukRequest = await service.startOtp("+447500123456", "127.0.0.2");
  const uk = await service.verifyOtp("+447500123456", ukRequest.requestId, "123456", true);
  await service.updateProfile(uae.id, { name: "UAE customer", email: "uae@example.com" });
  const ukSession = await service.createSession(uk.id);
  const current = await service.getSession(ukSession.token);
  assert.equal(current?.identity.id, uk.id);
  assert.equal(current?.identity.phone, "+447500123456");
  assert.equal(current?.identity.email, null);
  assert.ok(current?.identity.marketingConsent);
});

test("sessions can be destroyed and profile updates require the verified identity", async () => {
  const service = new IdentityService(new MockOtpProvider("123456"));
  const sent = await service.startOtp("+919934456783", "127.0.0.1");
  const identity = await service.verifyOtp("+919934456783", sent.requestId, "123456", false);
  await service.updateProfile(identity.id, { name: "Tushar", email: "tushar@example.com" });
  const session = await service.createSession(identity.id);
  assert.equal((await service.getSession(session.token))?.identity.email, "tushar@example.com");
  await service.destroySession(session.token);
  assert.equal(await service.getSession(session.token), null);
});

test("login handoffs are one-time and do not expose a reusable session token", async () => {
  const service = new IdentityService(new MockOtpProvider("123456"));
  const identity = await service.completeVerifiedPhone("14165550123", false, "en-CA");
  const handoff = await service.createLoginHandoff(identity.id, "/cart");
  assert.match(handoff.code, /^[A-Za-z0-9_-]{20,}$/);
  const completed = await service.consumeLoginHandoff(handoff.code);
  assert.equal(completed.returnPath, "/cart");
  assert.ok(completed.session.token.length >= 32);
  await assert.rejects(() => service.consumeLoginHandoff(handoff.code), /expired or already used/);
});

test("handoff redirects accept only a local storefront path", () => {
  assert.equal(safeStorefrontReturnPath("/cart?view=drawer"), "/cart?view=drawer");
  assert.equal(safeStorefrontReturnPath("https://attacker.example"), "/");
  assert.equal(safeStorefrontReturnPath("//attacker.example"), "/");
});

test("OTP diagnostics keep a supplied correlation id and never need sensitive request data", () => {
  const request = new Request("https://account.example/account/api/otp/widget-verify", { headers: { "x-fashionpur-attempt": "attempt_123456789" } });
  assert.equal(otpCorrelationId(request), "attempt_123456789");
  assert.equal(otpFailureCategory(new Error("MSG91 could not validate this OTP.")), "provider_rejected");
  assert.equal(otpFailureCategory(new Error("Unexpected database failure")), "application_rejected");
});

test("OTP send rate limit protects a phone number", async () => {
  const service = new IdentityService(new MockOtpProvider("123456"));
  await service.startOtp("+919934456783", "127.0.0.1");
  await service.startOtp("+919934456783", "127.0.0.2");
  await service.startOtp("+919934456783", "127.0.0.3");
  await assert.rejects(() => service.startOtp("+919934456783", "127.0.0.4"), /Too many/);
});

test("CSRF tokens are required for authenticated JSON mutations", () => {
  assert.doesNotThrow(() => assertCsrf("correct-token", "correct-token"));
  assert.throws(() => assertCsrf(null, "correct-token"), (error: unknown) => error instanceof Response && error.status === 403);
  assert.throws(() => assertCsrf("wrong-token", "correct-token"), (error: unknown) => error instanceof Response && error.status === 403);
});
