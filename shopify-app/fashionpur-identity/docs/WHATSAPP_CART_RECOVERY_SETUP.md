# MSG91 WhatsApp Cart Abandonment Recovery — Setup Guide

All sending code fails **closed** until you explicitly enable it in Vercel Environment Variables and activate your WhatsApp Business number in MSG91.

## 1. Activate WhatsApp Number in MSG91 (`+91 98731 86107`)

1. Open **Meta Business Manager → WhatsApp Manager → Phone Numbers** and verify WABA `1053434139860741` (`FASHIONPUR INDIA`). Disable 2FA PIN temporarily if re-onboarding fails, and confirm the number is not registered on the consumer WhatsApp / WhatsApp Business phone app.
2. Open **MSG91 → WhatsApp → Number** (`control.msg91.com/app/m/l/whatsapp/number`). Use **Action** (or **+ Add Number**) to finish Meta Embedded Signup and verify via SMS/Voice OTP until **Status** turns **Active / Connected**.
3. Verify **Meta Business Billing** and **MSG91 Wallet** balance are funded.
4. Create and submit a **`Marketing`** template in **MSG91 → WhatsApp → Templates** (example: `fashionpur_cart_abandon_v1`, language `en`):
   - Body: `Hi {{1}}, you left {{2}} waiting in your Fashionpur shopping bag (Total: {{3}}). Complete your order before it sells out!`
   - CTA Button: **Visit Website** → `https://www.fashionpur.com/cart`
   - Wait until Meta shows **Approved**.
5. Point MSG91's **WhatsApp Delivery & Inbound Webhook** to:
   `https://account-staging.fashionpur.com/webhooks/msg91/whatsapp?token=<YOUR_WHATSAPP_WEBHOOK_SECRET>`
   *(or send header `x-fashionpur-webhook-secret`).*

## 2. Vercel Environment Variables

Set these in **Vercel → `fashionpur-identity-test` → Settings → Environment Variables**:

| Variable | Example / Default | Purpose |
|---|---|---|
| `WHATSAPP_RECOVERY_ENABLED` | `false` (start) → `true` (after allowlist test) | Master kill-switch (fails closed when not `"true"`). |
| `WHATSAPP_TEST_ALLOWLIST` | `+919934423623` (leave blank for live all opted-in) | Restricts sends during staging test. |
| `MSG91_AUTH_KEY` | *(server-only key)* | Already used by OTP verify; reused for WhatsApp API. |
| `MSG91_WHATSAPP_INTEGRATED_NUMBER` | `919873186107` | Active WABA phone number (digits only). |
| `MSG91_WHATSAPP_CART_TEMPLATE` | `fashionpur_cart_abandon_v1` | Approved Meta Marketing template name. |
| `MSG91_WHATSAPP_REMOVED_TEMPLATE` | *(optional)* | If set, also sends `cart_changed` removed-item reminders. |
| `MSG91_WHATSAPP_TEMPLATE_LANG` | `en` | Template language code. |
| `CART_ABANDON_DELAY_MINUTES` | `30` | Minutes of idle time before a cart qualifies. |
| `CART_ABANDON_MAX_AGE_HOURS` | `48` | Ignore stale carts older than this. |
| `CART_RECOVERY_COOLDOWN_HOURS` | `24` | Max 1 reminder per customer within this window. |
| `CRON_SECRET` | *(long random string)* | Bearer token required by `/api/internal/cart-recovery`. |
| `WHATSAPP_WEBHOOK_SECRET` | *(long random string)* | Required by `/webhooks/msg91/whatsapp`. |

## 3. Triggering the Worker Every 5 Minutes on Vercel Hobby

Because Vercel **Hobby** limits native `vercel.json` crons to once per day, trigger the endpoint every 5 minutes using **Upstash QStash**, **cron-job.org**, or **GitHub Actions**:

```bash
curl -X POST https://account-staging.fashionpur.com/api/internal/cart-recovery \
  -H "Authorization: Bearer $CRON_SECRET"
```

## 4. Safe Verification Sequence

1. Apply database migration (`npx prisma migrate deploy` with `DIRECT_URL` or via build/migration command).
2. Confirm [WHATSAPP_MARKETING_CONSENT_REVIEW.md](./WHATSAPP_MARKETING_CONSENT_REVIEW.md) guidance is satisfied with MSG91 & Meta before messaging real customers.
3. Set `WHATSAPP_RECOVERY_ENABLED=true` and `WHATSAPP_TEST_ALLOWLIST=+919934423623`.
4. Add an item while signed in as `+919934423623`, wait past `CART_ABANDON_DELAY_MINUTES`, invoke `/api/internal/cart-recovery`, and confirm **1** WhatsApp message arrives.
5. Reply `STOP` from `+919934423623` and verify `MarketingConsent` flips to `withdrawn` and future runs skip sending.
6. Clear `WHATSAPP_TEST_ALLOWLIST` only after step 4 and step 5 pass.
