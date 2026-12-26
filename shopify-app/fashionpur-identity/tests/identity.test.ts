import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { IdentityService, LOGIN_WHATSAPP_CONSENT_VERSION, LOGIN_WHATSAPP_NOTICE, normalizePhone } from "../app/services/identity.server";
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
import { action as widgetVerifyAction } from "../app/routes/account.api.otp.widget-verify";
import { syncIdentityWithShopify } from "../app/services/shopify-customer.server";

async function popupStateContract() {
  const source = await readFile(new URL("../extensions/fashionpur-identity/assets/fashionpur-identity-popup-state.js", import.meta.url), "utf8");
  const context: Record<string, unknown> = {};
  context.window = context;
  context.globalThis = context;
  vm.runInNewContext(source, context);
  return context.FashionpurIdentityPopupState as {
    DEFAULT_OTP_LENGTH: number;
    DEFAULT_CART_DELAY_SECONDS: number;
    DEFAULT_DISMISS_DAYS: number;
    DEFAULT_CART_HEADING: string;
    DEFAULT_CART_DESCRIPTION: string;
    cartSignature(cart: unknown): string;
    extractProviderError(reason: unknown, fallback?: string): string;
    isDesktopExitIntent(eventLike: { clientY?: number; hasRelatedTarget?: boolean; busyInteracting?: boolean }): boolean;
    isOtpCode(value: string, length?: number): boolean;
    isValidMobileForDialingCode(rawPhone: string, dialingCode?: string): boolean;
    formatCartItemsPreview(cart: unknown, maxItems?: number): {
      items: Array<{ title: string; variantTitle: string; quantity: number; imageUrl: string }>;
      overflowCount: number;
      itemCount: number;
      formattedTotal: string;
    };
    maskPhone(phone: string, dialingCode: string): string;
    popupCopyForContext(context: string, options?: { cartHeading?: string; cartDescription?: string; variant?: string }): {
      heading: string;
      description: string;
      submitLabel: string;
      consentSource: string;
      returnPathOverride: string | null;
    };
    resetVerification(): { stage: string; requestId: null; phone: null; resendUntil: 0; consent: false; error: null };
    shopperError(message: string): string;
    shouldTriggerCartPopup(state: Record<string, unknown>): boolean;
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
  assert.match(profileSource, /No saved addresses yet/);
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

    const htmlUnauthRes = await profileLoader({
      request: new Request("https://account-staging.fashionpur.com/account/profile", {
        headers: { accept: "text/html,application/xhtml+xml" },
      }),
    });
    assert.equal(htmlUnauthRes.status, 302);
    assert.equal(htmlUnauthRes.headers.get("location"), "https://www.fashionpur.com/?identity_login=1");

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

    // Saves, sets default, and deletes delivery address cleanly with validation
    const badAddr = new FormData();
    badAddr.set("intent", "address_save");
    badAddr.set("csrf", session.csrfToken);
    badAddr.set("recipientName", "");
    const badAddrRes = await profileAction({
      request: new Request("https://account-staging.fashionpur.com/account/profile", { method: "POST", headers: { cookie }, body: badAddr }),
    });
    assert.equal(badAddrRes.status, 400);

    const goodAddr = new FormData();
    goodAddr.set("intent", "address_save");
    goodAddr.set("csrf", session.csrfToken);
    goodAddr.set("recipientName", "Ananya Sharma");
    goodAddr.set("phone", "+919934423623");
    goodAddr.set("address1", "14MG Road");
    goodAddr.set("city", "Bengaluru");
    goodAddr.set("province", "KA");
    goodAddr.set("postalCode", "560001");
    goodAddr.set("countryCode", "IN");
    const addrRes = await profileAction({
      request: new Request("https://account-staging.fashionpur.com/account/profile", { method: "POST", headers: { cookie }, body: goodAddr }),
    });
    assert.equal(addrRes.status, 302);
    assert.equal((await service.getAddresses(identity.id)).length, 1);

    // Logout destroys session, clears cookie, and redirects directly to storefront
    const logoutForm = new FormData();
    logoutForm.set("intent", "logout");
    logoutForm.set("csrf", session.csrfToken);
    const logoutRes = await profileAction({
      request: new Request("https://account-staging.fashionpur.com/account/profile", { method: "POST", headers: { cookie }, body: logoutForm }),
    });
    assert.equal(logoutRes.status, 302);
    assert.equal(logoutRes.headers.get("location"), "https://www.fashionpur.com/?identity_logged_out=1");
    assert.match(logoutRes.headers.get("set-cookie") ?? "", /Max-Age=0/);
    assert.equal(await service.getSession(session.token), null);

    // Clicking Logout from a stale/expired profile tab still clears dead cookies and returns cleanly to Fashionpur.com
    const staleLogoutForm = new FormData();
    staleLogoutForm.set("intent", "logout");
    staleLogoutForm.set("csrf", "expired-csrf");
    const staleLogoutRes = await profileAction({
      request: new Request("https://account-staging.fashionpur.com/account/profile", { method: "POST", body: staleLogoutForm }),
    });
    assert.equal(staleLogoutRes.status, 302);
    assert.equal(staleLogoutRes.headers.get("location"), "https://www.fashionpur.com/?identity_logged_out=1");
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
  assert.match(script, /CHECKOUT_CONTROL/);
  assert.match(script, /razorpay/i);
  assert.match(script, /visibilitychange/);
  assert.match(script, /pagehide/);
  assert.match(script, /BroadcastChannel/);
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

test("verified OTP records the login WhatsApp notice with its exact evidence", async () => {
  const service = new IdentityService(new MockOtpProvider("123456"));
  const sent = await service.startOtp("+919934456783", "127.0.0.1");
  const identity = await service.verifyOtp("+919934456783", sent.requestId, "123456", true);
  assert.equal(identity.phone, "+919934456783");
  assert.equal(identity.marketingConsent?.source, "otp-login");
  assert.equal(identity.marketingConsent?.policyVersion, LOGIN_WHATSAPP_CONSENT_VERSION);
  assert.equal(identity.marketingConsent?.consentText, LOGIN_WHATSAPP_NOTICE);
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

test("Phase 1 cart exit popup triggers, suppression, copy, and deduplication contract", async () => {
  const popup = await popupStateContract();
  assert.equal(popup.DEFAULT_CART_DELAY_SECONDS, 15);
  assert.equal(popup.DEFAULT_DISMISS_DAYS, 7);

  const cartCopy = popup.popupCopyForContext("cart");
  assert.equal(cartCopy.heading, "Don't leave your favourites behind!");
  assert.equal(cartCopy.description, "Log in to save your shopping bag and continue shopping anytime.");
  assert.equal(cartCopy.submitLabel, "Continue with OTP");
  assert.equal(cartCopy.consentSource, "cart-exit-popup");
  assert.equal(cartCopy.returnPathOverride, "/cart");

  const loginCopy = popup.popupCopyForContext("login");
  assert.equal(loginCopy.heading, "Welcome to Fashionpur");
  assert.equal(loginCopy.submitLabel, "Continue securely");
  assert.equal(loginCopy.returnPathOverride, null);

  const base = {
    enabled: true,
    desktopEnabled: true,
    mobileEnabled: true,
    isMobile: false,
    isCartPage: true,
    itemCount: 1,
    authenticated: false,
    suppressed: false,
    popupOpen: false,
    checkoutInProgress: false,
    autoTriggered: false,
  };
  assert.equal(popup.shouldTriggerCartPopup(base), true);
  assert.equal(popup.shouldTriggerCartPopup({ ...base, isMobile: true }), true);
  assert.equal(popup.shouldTriggerCartPopup({ ...base, itemCount: 0 }), false);
  assert.equal(popup.shouldTriggerCartPopup({ ...base, authenticated: true }), false);
  assert.equal(popup.shouldTriggerCartPopup({ ...base, suppressed: true }), false);
  assert.equal(popup.shouldTriggerCartPopup({ ...base, popupOpen: true }), false);
  assert.equal(popup.shouldTriggerCartPopup({ ...base, checkoutInProgress: true }), false);
  assert.equal(popup.shouldTriggerCartPopup({ ...base, isCartPage: false }), false);
  assert.equal(popup.shouldTriggerCartPopup({ ...base, isMobile: true, mobileEnabled: false }), false);
  assert.equal(popup.shouldTriggerCartPopup({ ...base, isMobile: false, desktopEnabled: false }), false);

  assert.equal(popup.isDesktopExitIntent({ clientY: 4, hasRelatedTarget: false, busyInteracting: false }), true);
  assert.equal(popup.isDesktopExitIntent({ clientY: 60, hasRelatedTarget: false, busyInteracting: false }), false);
  assert.equal(popup.isDesktopExitIntent({ clientY: 4, hasRelatedTarget: true, busyInteracting: false }), false);
  assert.equal(popup.isDesktopExitIntent({ clientY: 4, hasRelatedTarget: false, busyInteracting: true }), false);

  const sig1 = popup.cartSignature({ token: "c1", item_count: 1, total_price: 349900, currency: "INR", items: [{ variant_id: 11, quantity: 1 }] });
  const sig2 = popup.cartSignature({ token: "c1", item_count: 2, total_price: 699800, currency: "INR", items: [{ variant_id: 11, quantity: 2 }] });
  assert.ok(sig1 && sig2 && sig1 !== sig2);
});

test("Theme app embed schema exposes configurable cart exit popup defaults without a marketing checkbox", async () => {
  const liquid = await readFile(new URL("../extensions/fashionpur-identity/blocks/identity-embed.liquid", import.meta.url), "utf8");
  for (const setting of [
    "cart_popup_enabled",
    "cart_popup_desktop",
    "cart_popup_mobile",
    "cart_popup_exit_intent",
    "cart_popup_delay_seconds",
    "cart_popup_dismiss_days",
    "cart_popup_heading",
    "cart_popup_description",
  ]) {
    assert.match(liquid, new RegExp(setting));
  }
  assert.doesNotMatch(liquid, /show_whatsapp_consent/);
});

test("WhatsApp consent keeps a previous opt-out across a later login acknowledgement", async () => {
  const service = new IdentityService(new MockOtpProvider("123456"));
  const customer = await service.completeVerifiedPhone("+919934456783", true, "en-IN", "cart-exit-popup");
  assert.equal(customer.marketingConsent?.source, "cart-exit-popup");

  // Logging in again without ticking consent preserves existing opt-in.
  const relogin = await service.completeVerifiedPhone("+919934456783", false, "en-IN", "otp-login");
  assert.equal(relogin.marketingConsent?.source, "cart-exit-popup");

  // Withdrawing consent persists across subsequent logins when consent stays unchecked.
  await service.updateMarketingConsent(customer.id, false);
  const afterWithdraw = await service.completeVerifiedPhone("+919934456783", true, "en-IN", "otp-login");
  assert.equal(afterWithdraw.marketingConsent, null);
});

test("login popup replaces the WhatsApp checkbox with the required notice", async () => {
  const source = await readFile(new URL("../extensions/fashionpur-identity/assets/fashionpur-identity.js", import.meta.url), "utf8");
  assert.match(source, /By continuing, you agree to receive Fashionpur cart reminders and offers on WhatsApp\. You can opt out anytime\./);
  assert.match(source, /consent: true/);
  assert.doesNotMatch(source, /fashionpur-otp__consent/);
  assert.doesNotMatch(source, /showWhatsappConsent/);
});

test("Cart association enforces claim secret and isolates customer bags across accounts", async () => {
  const service = new IdentityService(new MockOtpProvider("123456"));
  const secret = "a".repeat(64);
  service.upsertTestCart("cart-tok-1", secret, {
    currencyCode: "INR",
    totalAmount: 2499,
    itemCount: 1,
    lastActivityAt: new Date(),
    items: [{ title: "Silk Saree", quantity: 1, unitPrice: 2499, imageUrl: null }],
  });

  const customerA = await service.completeVerifiedPhone("+919934456783", false, "en-IN");
  const customerB = await service.completeVerifiedPhone("+919934456784", false, "en-IN");

  // Wrong claim secret cannot claim the cart.
  await service.claimCart(customerA.id, "cart-tok-1", "b".repeat(64));
  assert.equal(await service.getActiveBag(customerA.id), null);

  // Valid claim secret associates cart with Customer A only.
  await service.claimCart(customerA.id, "cart-tok-1", secret);
  assert.equal((await service.getActiveBag(customerA.id))?.itemCount, 1);
  assert.equal(await service.getActiveBag(customerB.id), null);

  // Switching account in the same browser with valid claim secret transfers ownership to Customer B.
  await service.claimCart(customerB.id, "cart-tok-1", secret);
  assert.equal(await service.getActiveBag(customerA.id), null);
  assert.equal((await service.getActiveBag(customerB.id))?.itemCount, 1);
});

test("MSG91 widget verifier rejects malformed tokens before calling MSG91 and RLS migration secures all tables", async () => {
  let called = false;
  await assert.rejects(
    () => verifyMsg91WidgetAccessToken("invalid token with spaces!", {
      OTP_PROVIDER: "msg91-widget",
      MSG91_WIDGET_ID: "w",
      MSG91_WIDGET_TOKEN: "t",
      MSG91_AUTH_KEY: "k",
    }, async () => { called = true; return new Response("{}"); }),
    /verification result is invalid/,
  );
  assert.equal(called, false);

  const migration = await readFile(
    new URL("../prisma/migrations/20261214120000_consent_text_and_rls_hardening/migration.sql", import.meta.url),
    "utf8",
  );
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/);
  assert.match(migration, /REVOKE ALL ON TABLE/);
  assert.match(migration, /MarketingConsent/);
});

test("widget-verify enforces allowed storefront origin and per-IP rate limiting while proxy.cart enforces claim secret", async () => {
  const previousOrigin = process.env.STOREFRONT_ORIGIN;
  process.env.STOREFRONT_ORIGIN = "https://www.fashionpur.com";
  try {
    const forbidden = await widgetVerifyAction({
      request: new Request("https://account-staging.fashionpur.com/account/api/otp/widget-verify", {
        method: "POST",
        headers: { origin: "https://evil.example", "content-type": "application/json" },
        body: "{}",
      }),
    });
    assert.equal(forbidden.status, 403);

    let lastStatus = 0;
    for (let i = 0; i < 21; i += 1) {
      const res = await widgetVerifyAction({
        request: new Request("https://account-staging.fashionpur.com/account/api/otp/widget-verify", {
          method: "POST",
          headers: { origin: "https://www.fashionpur.com", "x-forwarded-for": "198.51.100.42", "content-type": "application/json" },
          body: JSON.stringify({ accessToken: "invalid token" }),
        }),
      });
      lastStatus = res.status;
    }
    assert.equal(lastStatus, 429);
  } finally {
    if (previousOrigin === undefined) delete process.env.STOREFRONT_ORIGIN;
    else process.env.STOREFRONT_ORIGIN = previousOrigin;
  }

  const proxySource = await readFile(new URL("../app/routes/proxy.cart.ts", import.meta.url), "utf8");
  assert.match(proxySource, /timingSafeEqual/);
  assert.match(proxySource, /status = lines\.length > 0 \? "active" : "cleared"/);
  assert.match(proxySource, /authenticate\.public\.appProxy/);
});

test("storefront script executes cart exit-intent, 15s fallback, checkout cancellation, and 7-day suppression cleanly", async () => {
  const stateSource = await readFile(new URL("../extensions/fashionpur-identity/assets/fashionpur-identity-popup-state.js", import.meta.url), "utf8");
  const scriptSource = await readFile(new URL("../extensions/fashionpur-identity/assets/fashionpur-identity.js", import.meta.url), "utf8");

  function runStorefrontSim(options: { pathname: string; authenticated: boolean; itemCount: number; dismissedUntil?: number }) {
    const storage = new Map<string, string>();
    if (options.dismissedUntil) storage.set("fashionpur_identity_cart_dismissed_until_v2", String(options.dismissedUntil));
    const listeners = new Map<string, Array<(e: unknown) => void>>();
    const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
    let nextTimerId = 1;

    class FakeElement {
      tagName: string;
      hidden = false;
      disabled = false;
      checked = false;
      value = "";
      textContent = "";
      innerHTML = "";
      className = "";
      style: Record<string, string> = {};
      dataset: Record<string, string> = {};
      attributes = new Map<string, string>();
      children: FakeElement[] = [];
      localListeners = new Map<string, Array<(e: unknown) => void>>();
      constructor(tag = "div") { this.tagName = tag.toUpperCase(); }
      setAttribute(k: string, v: string) { this.attributes.set(k, v); }
      getAttribute(k: string) { return this.attributes.get(k) ?? null; }
      hasAttribute(k: string) { return this.attributes.has(k); }
      addEventListener(type: string, fn: (e: unknown) => void) {
        const list = this.localListeners.get(type) ?? [];
        list.push(fn);
        this.localListeners.set(type, list);
      }
      dispatch(type: string, event: Record<string, unknown> = {}) {
        for (const fn of this.localListeners.get(type) ?? []) fn(event);
      }
      append(...nodes: FakeElement[]) { this.children.push(...nodes); }
      after() {}
      replaceChildren() {}
      focus() {}
      matches() { return false; }
      contains() { return false; }
      closest(sel: string) {
        if (sel.includes("checkout") && this.attributes.has("data-is-checkout")) return this;
        if (sel.includes("data-identity-login") && this.attributes.has("data-identity-login")) return this;
        return null;
      }
      querySelector(sel: string) {
        if (sel === "#fashionpur-otp-title") return titleEl;
        if (sel === '[data-step="number"] .fashionpur-otp__intro') return introEl;
        if (sel === ".fashionpur-otp__continue") return continueBtn;
        if (sel === ".fashionpur-otp__phone") return phoneEl;
        if (sel === ".fashionpur-otp__country") return countryEl;
        if (sel === ".fashionpur-otp__code") return codeEl;
        if (sel === ".fashionpur-otp__error") return errorEl;
        if (sel === ".fashionpur-otp__consent") return consentLabelEl;
        if (sel === ".fashionpur-otp__consent input") return consentInputEl;
        if (sel === '[data-step="number"]') return numberStepEl;
        if (sel === '[data-step="code"]') return codeStepEl;
        if (sel === "[data-otp-destination]") return destEl;
        if (sel === ".fashionpur-otp__change") return changeBtn;
        if (sel === ".fashionpur-otp__close") return closeBtn;
        if (sel === ".fashionpur-otp__dismiss") return dismissBtn;
        if (sel === ".fashionpur-otp__terms") return null;
        if (sel === "[data-identity-login]") return loginTriggerEl;
        if (sel === "[data-identity-account]") return accountTriggerEl;
        return null;
      }
      querySelectorAll(sel: string) {
        if (sel === "#fashionpur-otp-countries option") return [indiaOption];
        return [];
      }
    }

    const hostEl = new FakeElement("fashionpur-identity");
    hostEl.dataset = {
      accountUrl: "https://account-staging.fashionpur.com",
      cartEndpoint: "/apps/fashionpur-identity/cart",
      returnTo: options.pathname,
      delay: "15000",
      country: "IN",
      otpLength: "4",
      cartPopupEnabled: "true",
      cartPopupDesktop: "true",
      cartPopupMobile: "true",
      cartPopupExitIntent: "true",
      cartPopupDismissDays: "7",
      showWhatsappConsent: "true",
    };
    const modalEl = new FakeElement("section");
    const titleEl = new FakeElement("h2");
    const introEl = new FakeElement("p");
    const continueBtn = new FakeElement("button");
    const phoneEl = new FakeElement("input");
    const countryEl = new FakeElement("input");
    const codeEl = new FakeElement("input");
    const errorEl = new FakeElement("p");
    const consentLabelEl = new FakeElement("label");
    const consentInputEl = new FakeElement("input");
    const numberStepEl = new FakeElement("section");
    const codeStepEl = new FakeElement("section");
    const destEl = new FakeElement("p");
    const changeBtn = new FakeElement("button");
    const closeBtn = new FakeElement("button");
    const dismissBtn = new FakeElement("button");
    const loginTriggerEl = new FakeElement("button");
    loginTriggerEl.setAttribute("data-identity-login", "");
    const accountTriggerEl = new FakeElement("button");
    const indiaOption = new FakeElement("option");
    indiaOption.dataset = { code: "IN" };
    indiaOption.value = "🇮🇳 India +91";

    let createSectionCount = 0;
    const documentObj = {
      documentElement: new FakeElement("html"),
      activeElement: null,
      head: new FakeElement("head"),
      body: new FakeElement("body"),
      createElement(tag: string) {
        if (tag === "section" && createSectionCount++ === 0) return modalEl;
        return new FakeElement(tag);
      },
      getElementById() { return null; },
      querySelector(sel: string) { return sel === "fashionpur-identity" ? hostEl : null; },
      addEventListener(type: string, fn: (e: unknown) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
    };

    const windowObj: Record<string, unknown> = {
      innerWidth: 1280,
      matchMedia: () => ({ matches: false }),
      location: { pathname: options.pathname, search: "", origin: "https://www.fashionpur.com", assign() {} },
      addEventListener() {},
      fetch: async (url: string) => {
        if (String(url).includes("/account/api/session")) {
          return { ok: true, json: async () => ({ authenticated: options.authenticated }) };
        }
        if (String(url).includes("/cart.js")) {
          return {
            ok: true,
            json: async () => ({
              token: "cart-tok",
              currency: "INR",
              item_count: options.itemCount,
              total_price: options.itemCount * 100000,
              items: options.itemCount ? [{ variant_id: 1, title: "Saree", quantity: options.itemCount, final_price: 100000 }] : [],
            }),
          };
        }
        return { ok: true, status: 204, json: async () => ({}) };
      },
    };
    windowObj.window = windowObj;
    windowObj.document = documentObj;
    windowObj.Element = FakeElement;
    windowObj.HTMLElement = FakeElement;
    windowObj.KeyboardEvent = class {};
    windowObj.Request = class { url = ""; };
    windowObj.URL = URL;
    windowObj.URLSearchParams = URLSearchParams;
    windowObj.navigator = { language: "en-IN" };
    windowObj.crypto = { getRandomValues: (arr: Uint8Array) => arr.fill(7), randomUUID: () => "uuid-1" };
    windowObj.localStorage = { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => { storage.set(k, v); } };
    windowObj.MutationObserver = class { observe() {} };
    windowObj.setTimeout = (fn: () => void, ms: number) => {
      const id = nextTimerId++;
      timers.push({ fn, ms, cleared: false });
      return id;
    };
    windowObj.clearTimeout = (id: number) => { if (timers[id - 1]) timers[id - 1].cleared = true; };
    windowObj.setInterval = () => 1;
    windowObj.clearInterval = () => {};
    windowObj.globalThis = windowObj;

    vm.runInNewContext(stateSource, windowObj);
    vm.runInNewContext(scriptSource, windowObj);
    return {
      modalEl,
      titleEl,
      continueBtn,
      dismissBtn,
      loginTriggerEl,
      storage,
      timers,
      emitDoc(type: string, event: Record<string, unknown>) {
        for (const fn of listeners.get(type) ?? []) fn(event);
      },
    };
  }

  // Case 1: Desktop exit-intent on non-empty /cart opens cart copy and Not now suppresses for 7 days.
  const sim1 = runStorefrontSim({ pathname: "/cart", authenticated: false, itemCount: 1 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sim1.modalEl.hidden, true);
  sim1.emitDoc("mouseout", { clientY: 3, relatedTarget: null });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sim1.modalEl.hidden, false);
  assert.equal(sim1.titleEl.textContent, "Don't leave your favourites behind!");
  assert.equal(sim1.continueBtn.textContent, "Continue with OTP");
  sim1.dismissBtn.dispatch("click");
  assert.equal(sim1.modalEl.hidden, true);
  assert.ok(Number(sim1.storage.get("fashionpur_identity_cart_dismissed_until_v2")) > Date.now() + 6 * 86400000);

  // Case 2: Suppressed browser does NOT auto-open on exit intent, yet manual Sign in still works!
  const sim2 = runStorefrontSim({ pathname: "/cart", authenticated: false, itemCount: 1, dismissedUntil: Date.now() + 86400000 });
  await new Promise((r) => setTimeout(r, 20));
  sim2.emitDoc("mouseout", { clientY: 2, relatedTarget: null });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sim2.modalEl.hidden, true);
  sim2.emitDoc("click", { target: sim2.loginTriggerEl, preventDefault() {} });
  assert.equal(sim2.modalEl.hidden, false);
  assert.equal(sim2.titleEl.textContent, "Welcome to Fashionpur");

  // Case 3: Empty cart and authenticated shopper never trigger cart popup; checkout click cancels timer.
  const simEmpty = runStorefrontSim({ pathname: "/cart", authenticated: false, itemCount: 0 });
  await new Promise((r) => setTimeout(r, 20));
  simEmpty.emitDoc("mouseout", { clientY: 2, relatedTarget: null });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(simEmpty.modalEl.hidden, true);

  const simAuth = runStorefrontSim({ pathname: "/cart", authenticated: true, itemCount: 2 });
  await new Promise((r) => setTimeout(r, 20));
  simAuth.emitDoc("mouseout", { clientY: 2, relatedTarget: null });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(simAuth.modalEl.hidden, true);

  // Case 4: Clicking checkout/Magic Checkout cancels scheduled 15s timer and blocks exit-intent.
  const simCheckout = runStorefrontSim({ pathname: "/cart", authenticated: false, itemCount: 1 });
  await new Promise((r) => setTimeout(r, 20));
  const checkoutTarget = Object.assign(Object.create(simCheckout.loginTriggerEl), {
    attributes: new Map([["data-is-checkout", "1"]]),
  });
  simCheckout.emitDoc("click", { target: checkoutTarget, preventDefault() {} });
  simCheckout.emitDoc("mouseout", { clientY: 2, relatedTarget: null });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(simCheckout.modalEl.hidden, true);
});

test("cart-removal flow bypasses abandonment suppression and replays only after a snapshot attempt", async () => {
  const source = await readFile(new URL("../extensions/fashionpur-identity/assets/fashionpur-identity.js", import.meta.url), "utf8");
  const stateSource = await readFile(new URL("../extensions/fashionpur-identity/assets/fashionpur-identity-popup-state.js", import.meta.url), "utf8");

  assert.match(stateSource, /context === "removal"/);
  assert.match(stateSource, /DEFAULT_REMOVAL_HEADING/);
  assert.match(source, /const isRemovalPopupEligible/);
  assert.doesNotMatch(source.match(/const isRemovalPopupEligible[\s\S]*?\n {2}\);/)?.[0] ?? "", /isSuppressed/);
  assert.match(source, /pendingAbandonedAction\?\.type === "remove"/);
  assert.match(source, /Promise\.race\(\[capture\(\{ force: true \}\), pause\(1200\)\]\)/);
  assert.match(source, /removal\.popup_failed/);
  assert.match(source, /popupContext === "saved" \|\| \(popupContext === "removal" && storefrontAuthenticated\)/);
});

test("session cookies and action origins support both .fashionpur.com subdomains and Vercel deployments", async () => {
  const sessionSource = await readFile(new URL("../app/services/customer-session.server.ts", import.meta.url), "utf8");
  const routerConfigSource = await readFile(new URL("../react-router.config.ts", import.meta.url), "utf8");

  assert.match(sessionSource, /__Secure-fashionpur_identity/);
  assert.match(sessionSource, /__Host-fashionpur_identity/);
  assert.match(sessionSource, /Domain=\.fashionpur\.com/);
  assert.match(routerConfigSource, /fashionpur-identity-test\.vercel\.app/);
  assert.match(routerConfigSource, /\*\.vercel\.app/);
});

test("a logged-in mobile shopper gets a saved-bag reminder before leaving a non-empty cart", async () => {
  const popup = await popupStateContract();
  const source = await readFile(new URL("../extensions/fashionpur-identity/assets/fashionpur-identity.js", import.meta.url), "utf8");

  const copy = popup.popupCopyForContext("saved");
  assert.equal(copy.heading, "Your bag is saved");
  assert.equal(copy.submitLabel, "Continue shopping");
  assert.match(source, /const isSavedBagReminderEligible/);
  assert.match(source, /isMobileViewport\(\)/);
  assert.match(source, /context: savedBagReminder \? "saved" : "cart"/);
  assert.match(source, /popupContext === "saved" && storefrontAuthenticated/);
  assert.match(source, /if \(popupContext === "saved" \|\| \(popupContext === "removal" && storefrontAuthenticated\)\) setStep\("saved"\)/);
  assert.match(source, /saved_bag\.continued/);
});

test("recovery foundation retains removed lines, deduplicates waiting work, and cancels it on order completion", async () => {
  const proxySource = await readFile(new URL("../app/routes/proxy.cart.ts", import.meta.url), "utf8");
  const webhookSource = await readFile(new URL("../app/services/shopify-order-webhook.server.ts", import.meta.url), "utf8");
  const schemaSource = await readFile(new URL("../prisma/schema.prisma", import.meta.url), "utf8");

  assert.match(proxySource, /customerCartRemovedLine\.createMany/);
  assert.match(proxySource, /cartRecoveryReminder\.upsert/);
  assert.match(proxySource, /awaiting_eligibility/);
  assert.match(webhookSource, /cancelReason: "order_completed"/);
  assert.match(webhookSource, /shopifyCartToken: payload\.cart_token/);
  assert.match(webhookSource, /status: \{ not: "cancelled" \}/);
  assert.match(schemaSource, /@@unique\(\[cartId, kind\]\)/);
});

test("Shopify customer sync prevents ambiguous takeover, syncs unique matches, creates new customers, and handles missing scopes", async () => {
  const service = new IdentityService(new MockOtpProvider("123456"));
  const identity = await service.completeVerifiedPhone("+919934456783", false, "en-IN");

  // 1. Missing offline store session degrades gracefully
  const noSession = await syncIdentityWithShopify(identity, service, async () => null);
  assert.equal(noSession.status, "no_store_session");

  // 2. Ambiguous multi-match refuses linking to prevent takeover
  const ambiguous = await syncIdentityWithShopify(identity, service, async () => ({
    shop: "fashionpur.myshopify.com",
    scope: "read_customers,write_customers,read_orders",
    graphql: async () => new Response(JSON.stringify({
      data: {
        customers: {
          edges: [
            { node: { id: "gid://shopify/Customer/1", defaultPhoneNumber: { phoneNumber: "+919934456783" } } },
            { node: { id: "gid://shopify/Customer/2", defaultPhoneNumber: { phoneNumber: "+919934456783" } } },
          ],
        },
      },
    })),
  }));
  assert.equal(ambiguous.status, "ambiguous_match");
  assert.equal(identity.shopifyCustomerId, null);

  // 3. Unique phone match links customer and syncs orders + addresses
  const linked = await syncIdentityWithShopify(identity, service, async () => ({
    shop: "fashionpur.myshopify.com",
    scope: "read_customers,write_customers,read_orders",
    graphql: async (query) => {
      if (query.includes("FashionpurFindCustomerByPhone")) {
        return new Response(JSON.stringify({
          data: {
            customers: {
              edges: [{ node: { id: "gid://shopify/Customer/42", defaultPhoneNumber: { phoneNumber: "+919934456783" } } }],
            },
          },
        }));
      }
      return new Response(JSON.stringify({
        data: {
          customer: {
            id: "gid://shopify/Customer/42",
            defaultPhoneNumber: { phoneNumber: "+919934456783" },
            defaultAddress: { id: "gid://shopify/MailingAddress/9" },
            addresses: [{
              id: "gid://shopify/MailingAddress/9",
              name: "Riya",
              phone: "+919934456783",
              address1: "21 Park St",
              city: "Kolkata",
              province: "WB",
              zip: "700016",
              countryCodeV2: "IN",
            }],
            orders: {
              edges: [{
                node: {
                  id: "gid://shopify/Order/9001",
                  name: "#FP1042",
                  createdAt: "2026-12-10T10:00:00Z",
                  displayFinancialStatus: "PAID",
                  displayFulfillmentStatus: "FULFILLED",
                  statusPageUrl: "https://www.fashionpur.com/orders/abc",
                  totalPriceSet: { shopMoney: { amount: "3499.00", currencyCode: "INR" } },
                },
              }],
            },
          },
        },
      }));
    },
  }));
  assert.equal(linked.status, "linked");
  assert.equal(linked.shopifyCustomerId, "gid://shopify/Customer/42");
  assert.equal(linked.ordersSynced, 1);
  assert.equal(linked.addressesSynced, 1);
  assert.equal((await service.getOrders(identity.id))[0].orderName, "#FP1042");
  assert.equal((await service.getAddresses(identity.id))[0].city, "Kolkata");

  // 4. Order webhooks exist
  const createWebhook = await readFile(new URL("../app/routes/webhooks.orders.create.tsx", import.meta.url), "utf8");
  const updatedWebhook = await readFile(new URL("../app/routes/webhooks.orders.updated.tsx", import.meta.url), "utf8");
  assert.match(createWebhook, /handleOrderWebhookRequest/);
  assert.match(updatedWebhook, /handleOrderWebhookRequest/);
});

test("widget-verify enforces single-use replay guard, expectedPhone binding, and client resend limit", async () => {
  const previousEnv = {
    OTP_PROVIDER: process.env.OTP_PROVIDER,
    MSG91_WIDGET_ID: process.env.MSG91_WIDGET_ID,
    MSG91_WIDGET_TOKEN: process.env.MSG91_WIDGET_TOKEN,
    MSG91_AUTH_KEY: process.env.MSG91_AUTH_KEY,
    APP_SECRET: process.env.APP_SECRET,
    STOREFRONT_ORIGIN: process.env.STOREFRONT_ORIGIN,
    CUSTOMER_ACCOUNT_URL: process.env.CUSTOMER_ACCOUNT_URL,
  };
  const previousFetch = globalThis.fetch;
  let msg91Calls = 0;

  process.env.OTP_PROVIDER = "msg91-widget";
  process.env.MSG91_WIDGET_ID = "widget-test";
  process.env.MSG91_WIDGET_TOKEN = "token-test";
  process.env.MSG91_AUTH_KEY = "auth-test";
  process.env.APP_SECRET = "test-secret-for-widget-verify";
  process.env.STOREFRONT_ORIGIN = "https://www.fashionpur.com";
  process.env.CUSTOMER_ACCOUNT_URL = "https://account-staging.fashionpur.com";

  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.includes("verifyAccessToken")) {
      msg91Calls += 1;
      return new Response(JSON.stringify({ type: "success", message: "919934456799" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    // 1. Mismatched expectedPhone rejects cleanly
    const mismatchResponse = await widgetVerifyAction({
      request: new Request("https://account-staging.fashionpur.com/account/api/otp/widget-verify", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://www.fashionpur.com",
          "x-forwarded-for": "198.51.100.10",
        },
        body: JSON.stringify({
          accessToken: "jwt.replay.check.mismatch",
          expectedPhone: "+919900000001",
        }),
      }),
    });
    assert.equal(mismatchResponse.status, 400);
    assert.equal(msg91Calls, 1);

    // 2. First verified submission succeeds; second submission of same token is blocked before calling MSG91 again
    const firstResponse = await widgetVerifyAction({
      request: new Request("https://account-staging.fashionpur.com/account/api/otp/widget-verify", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://www.fashionpur.com",
          "x-forwarded-for": "198.51.100.11",
        },
        body: JSON.stringify({
          accessToken: "jwt.replay.check.once",
          expectedPhone: "+919934456799",
        }),
      }),
    });
    assert.equal(firstResponse.status, 200);
    const firstPayload = await firstResponse.json() as { handoffUrl?: string };
    assert.match(firstPayload.handoffUrl ?? "", /code=/);
    assert.equal(msg91Calls, 2);

    const replayResponse = await widgetVerifyAction({
      request: new Request("https://account-staging.fashionpur.com/account/api/otp/widget-verify", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://www.fashionpur.com",
          "x-forwarded-for": "198.51.100.11",
        },
        body: JSON.stringify({
          accessToken: "jwt.replay.check.once",
          expectedPhone: "+919934456799",
        }),
      }),
    });
    assert.equal(replayResponse.status, 400);
    assert.equal(msg91Calls, 2);
  } finally {
    globalThis.fetch = previousFetch;
    Object.entries(previousEnv).forEach(([key, value]) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }

  const assetSource = await readFile(new URL("../extensions/fashionpur-identity/assets/fashionpur-identity.js", import.meta.url), "utf8");
  assert.match(assetSource, /maxResends/);
  assert.match(assetSource, /Resend limit reached/);
});

test("Nykaa-inspired popup validates mobile numbers, previews cart items, and gates auto rollout to draft themes", async () => {
  const popup = await popupStateContract();

  const loginCopy = popup.popupCopyForContext("login", { variant: "nykaa" });
  assert.equal(loginCopy.heading, "Log in or sign up");
  assert.equal(loginCopy.description, "Get personalised suggestions, offers & more");
  assert.equal(loginCopy.submitLabel, "Get OTP");

  const cartCopy = popup.popupCopyForContext("cart", { variant: "nykaa" });
  assert.equal(cartCopy.heading, "Don't leave your favourites behind!");
  assert.equal(cartCopy.submitLabel, "Save my bag");

  assert.equal(popup.isValidMobileForDialingCode("", "+91"), false);
  assert.equal(popup.isValidMobileForDialingCode("1234567890", "+91"), false);
  assert.equal(popup.isValidMobileForDialingCode("987654321", "+91"), false);
  assert.equal(popup.isValidMobileForDialingCode("9876543210", "+91"), true);
  assert.equal(popup.isValidMobileForDialingCode("98765-43210", "+91"), true);
  assert.equal(popup.isValidMobileForDialingCode("4155550134", "+1"), true);

  const preview = popup.formatCartItemsPreview({
    item_count: 5,
    total_price: 459800,
    currency: "INR",
    items: [
      { product_title: "Festive Kurta", quantity: 2, featured_image: { url: "//cdn.shopify.com/kurta.jpg" } },
      { product_title: "Banarasi Saree", quantity: 1, image: "https://cdn.shopify.com/saree.jpg" },
      { product_title: "Anarkali", quantity: 1 },
      { product_title: "Lehenga", quantity: 1 },
      { product_title: "Jhumka", quantity: 1 },
    ],
  }, 4);
  assert.equal(preview.items.length, 4);
  assert.equal(preview.overflowCount, 1);
  assert.equal(preview.itemCount, 5);
  assert.equal(preview.items[0].imageUrl, "https://cdn.shopify.com/kurta.jpg");
  assert.equal(preview.formattedTotal, "₹4,598");

  const liquid = await readFile(new URL("../extensions/fashionpur-identity/blocks/identity-embed.liquid", import.meta.url), "utf8");
  assert.match(liquid, /enable_nykaa_redesign/);
  assert.match(liquid, /data-ui-variant=/);
  assert.match(liquid, /data-logo-url=/);

  const css = await readFile(new URL("../extensions/fashionpur-identity/assets/fashionpur-identity.css", import.meta.url), "utf8");
  assert.match(css, /\[data-ui-variant="nykaa"\]/);
  assert.match(css, /\.fashionpur-otp__digits/);
  assert.match(css, /\.fashionpur-otp__cart-strip/);
});
