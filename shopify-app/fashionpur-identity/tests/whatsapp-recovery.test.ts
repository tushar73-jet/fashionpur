import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  buildMsg91WhatsappPayload,
  getMsg91WhatsappConfig,
  sendMsg91WhatsappTemplate,
} from "../app/services/msg91-whatsapp.server";
import {
  evaluateReminderEligibility,
  firstNameOrFallback,
  formatCartTotal,
  getRecoverySettings,
  hasActiveWhatsappOptIn,
  runCartRecoveryBatch,
  summarizeLineTitles,
} from "../app/services/cart-recovery.server";
import { action as recoveryAction } from "../app/routes/api.internal.cart-recovery";
import {
  action as whatsappWebhookAction,
  isWhatsappOptOutMessage,
  normalizeDeliveryStatus,
} from "../app/routes/webhooks.msg91.whatsapp";

test("MSG91 WhatsApp config fails closed and sanitizes integrated number", () => {
  assert.equal(getMsg91WhatsappConfig({}), null);
  assert.equal(getMsg91WhatsappConfig({ MSG91_AUTH_KEY: "k", MSG91_WHATSAPP_INTEGRATED_NUMBER: "919873186107" }), null);
  const cfg = getMsg91WhatsappConfig({
    MSG91_AUTH_KEY: "secret-auth-key",
    MSG91_WHATSAPP_INTEGRATED_NUMBER: "+91 98731-86107",
    MSG91_WHATSAPP_CART_TEMPLATE: "fashionpur_cart_abandon_v1",
  });
  assert.ok(cfg);
  assert.equal(cfg.integratedNumber, "919873186107");
  assert.equal(cfg.languageCode, "en");
  assert.equal(cfg.removedTemplateName, null);
});

test("MSG91 WhatsApp payload formats template parameters safely and handles responses", async () => {
  const cfg = {
    authKey: "secret-auth-key",
    integratedNumber: "919873186107",
    cartTemplateName: "fashionpur_cart_abandon_v1",
    removedTemplateName: null,
    languageCode: "en",
  };
  const payload = buildMsg91WhatsappPayload(cfg, {
    toPhoneE164: "+919934423623",
    templateName: cfg.cartTemplateName,
    parameters: ["Asha", "Banarasi\nSaree\tSilk", "₹3,499"],
  });
  assert.equal(payload.integrated_number, "919873186107");
  assert.equal(payload.payload.template.to_and_components[0].to[0], "919934423623");
  assert.equal(payload.payload.template.to_and_components[0].components.body_2.value, "Banarasi Saree Silk");

  let sentAuthHeader: string | null = null;
  const okRes = await sendMsg91WhatsappTemplate(
    cfg,
    { toPhoneE164: "+919934423623", templateName: cfg.cartTemplateName, parameters: ["Asha", "Saree", "₹3,499"] },
    async (_url, init) => {
      sentAuthHeader = new Headers(init?.headers).get("authkey");
      return new Response(JSON.stringify({ status: "success", data: { request_id: "wa-req-123" } }), { status: 200 });
    },
  );
  assert.equal(sentAuthHeader, "secret-auth-key");
  assert.deepEqual(okRes, { ok: true, providerMessageId: "wa-req-123" });

  const failRes = await sendMsg91WhatsappTemplate(
    cfg,
    { toPhoneE164: "+919934423623", templateName: cfg.cartTemplateName, parameters: ["Asha", "Saree", "₹3,499"] },
    async () => new Response(JSON.stringify({ status: "fail", hasError: true }), { status: 400 }),
  );
  assert.equal(failRes.ok, false);
  if (!failRes.ok) assert.doesNotMatch(failRes.reason, /secret-auth-key|9934423623/);

  const netRes = await sendMsg91WhatsappTemplate(
    cfg,
    { toPhoneE164: "+919934423623", templateName: cfg.cartTemplateName, parameters: ["Asha", "Saree", "₹3,499"] },
    async () => { throw new Error("network down"); },
  );
  assert.deepEqual(netRes, { ok: false, reason: "msg91_network_error" });
});

test("WhatsApp opt-in check respects withdrawals and ignores notice_presented alone", () => {
  const t1 = new Date("2026-12-20T10:00:00Z");
  const t2 = new Date("2026-12-21T10:00:00Z");
  const t3 = new Date("2026-12-22T10:00:00Z");

  assert.equal(hasActiveWhatsappOptIn([]), false);
  assert.equal(hasActiveWhatsappOptIn([{ status: "notice_presented", capturedAt: t2, withdrawnAt: null }]), false);
  assert.equal(hasActiveWhatsappOptIn([{ status: "opted_in", capturedAt: t1, withdrawnAt: null }]), true);
  assert.equal(hasActiveWhatsappOptIn([
    { status: "opted_in", capturedAt: t1, withdrawnAt: t2 },
    { status: "notice_presented", capturedAt: t3, withdrawnAt: null },
  ]), false);
  assert.equal(hasActiveWhatsappOptIn([
    { status: "opted_in", capturedAt: t1, withdrawnAt: t2 },
    { status: "opted_in", capturedAt: t3, withdrawnAt: null },
  ]), true);
});

test("Cart recovery eligibility guards block guests, orders, opt-outs, cooldown, and non-allowlisted phones", () => {
  const base = {
    kind: "abandoned_cart",
    cartStatus: "active",
    recoveredAt: null,
    lineCount: 2,
    removedLineCount: 0,
    hasCustomer: true,
    customerPhone: "+919934423623",
    hasSubsequentOrder: false,
    consents: [{ status: "opted_in", capturedAt: new Date("2026-12-20T10:00:00Z"), withdrawnAt: null }],
    hasRecentSentReminder: false,
    allowlist: null as Set<string> | null,
    hasTemplateForKind: true,
  };

  assert.deepEqual(evaluateReminderEligibility(base), { action: "send" });
  assert.deepEqual(evaluateReminderEligibility({ ...base, hasCustomer: false }), { action: "skip", reason: "no_verified_customer" });
  assert.deepEqual(evaluateReminderEligibility({ ...base, allowlist: new Set(["+919999999999"]) }), { action: "skip", reason: "not_in_allowlist" });
  assert.deepEqual(evaluateReminderEligibility({ ...base, allowlist: new Set(["+919934423623"]) }), { action: "send" });
  assert.deepEqual(evaluateReminderEligibility({ ...base, cartStatus: "converted" }), { action: "cancel", reason: "order_completed" });
  assert.deepEqual(evaluateReminderEligibility({ ...base, hasSubsequentOrder: true }), { action: "cancel", reason: "order_completed" });
  assert.deepEqual(evaluateReminderEligibility({ ...base, lineCount: 0 }), { action: "cancel", reason: "cart_empty" });
  assert.deepEqual(evaluateReminderEligibility({ ...base, consents: [] }), { action: "cancel", reason: "no_whatsapp_opt_in" });
  assert.deepEqual(evaluateReminderEligibility({ ...base, hasRecentSentReminder: true }), { action: "cancel", reason: "cooldown_active" });
  assert.deepEqual(evaluateReminderEligibility({ ...base, kind: "cart_changed", hasTemplateForKind: false }), { action: "skip", reason: "template_not_configured" });
});

test("Cart recovery runner fails closed when disabled and formats template variables cleanly", async () => {
  const settings = getRecoverySettings({ WHATSAPP_TEST_ALLOWLIST: "9934423623" });
  assert.equal(settings.enabled, false);
  assert.equal(settings.allowlist?.has("+919934423623"), true);
  assert.equal(formatCartTotal(3499, "INR"), "₹3,499");
  assert.equal(summarizeLineTitles(["Silk Saree", "Kurta Set", "Earrings"]), "Silk Saree + 2 more");
  assert.equal(firstNameOrFallback("Priya Sharma"), "Priya");
  assert.equal(firstNameOrFallback(null), "there");

  const disabledSummary = await runCartRecoveryBatch({ env: { WHATSAPP_RECOVERY_ENABLED: "false" } });
  assert.deepEqual(disabledSummary, {
    enabled: false,
    configured: false,
    discovered: 0,
    sent: 0,
    failed: 0,
    cancelled: 0,
    skipped: 0,
  });
});

test("Internal recovery endpoint and MSG91 webhook fail closed without secrets and parse STOP/status events", async () => {
  const prevCron = process.env.CRON_SECRET;
  const prevWebhook = process.env.WHATSAPP_WEBHOOK_SECRET;
  try {
    delete process.env.CRON_SECRET;
    delete process.env.WHATSAPP_WEBHOOK_SECRET;

    const uncfgCron = await recoveryAction({
      request: new Request("https://account-staging.fashionpur.com/api/internal/cart-recovery", { method: "POST" }),
    });
    assert.equal(uncfgCron.status, 503);

    const uncfgWh = await whatsappWebhookAction({
      request: new Request("https://account-staging.fashionpur.com/webhooks/msg91/whatsapp", { method: "POST", body: "{}" }),
    });
    assert.equal(uncfgWh.status, 503);

    process.env.CRON_SECRET = "cron-secret-test";
    process.env.WHATSAPP_WEBHOOK_SECRET = "wh-secret-test";

    const badCron = await recoveryAction({
      request: new Request("https://account-staging.fashionpur.com/api/internal/cart-recovery", {
        method: "POST",
        headers: { authorization: "Bearer wrong" },
      }),
    });
    assert.equal(badCron.status, 401);

    const badWh = await whatsappWebhookAction({
      request: new Request("https://account-staging.fashionpur.com/webhooks/msg91/whatsapp?token=wrong", {
        method: "POST",
        body: "{}",
      }),
    });
    assert.equal(badWh.status, 401);
  } finally {
    if (prevCron === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevCron;
    if (prevWebhook === undefined) delete process.env.WHATSAPP_WEBHOOK_SECRET;
    else process.env.WHATSAPP_WEBHOOK_SECRET = prevWebhook;
  }

  assert.equal(isWhatsappOptOutMessage("STOP"), true);
  assert.equal(isWhatsappOptOutMessage("unsubscribe please"), true);
  assert.equal(isWhatsappOptOutMessage("Hi, when will it ship?"), false);
  assert.equal(normalizeDeliveryStatus("Delivered"), "delivered");
  assert.equal(normalizeDeliveryStatus("READ"), "read");
  assert.equal(normalizeDeliveryStatus("undelivered"), "failed");
});

test("Storefront script claims active carts for signed-in shoppers via /account/api/cart/claim", async () => {
  const js = await readFile(new URL("../extensions/fashionpur-identity/assets/fashionpur-identity.js", import.meta.url), "utf8");
  const route = await readFile(new URL("../app/routes/account.api.cart.claim.ts", import.meta.url), "utf8");

  assert.match(js, /claimCurrentCartIfAuthenticated/);
  assert.match(js, /\/account\/api\/cart\/claim/);
  assert.match(route, /isAllowedStorefrontOrigin/);
  assert.match(route, /requireCustomerSession/);
  assert.match(route, /claimSecretHash/);
  assert.match(route, /OR: \[\{ customerId: null \}, \{ customerId: identity\.id \}\]/);
});
