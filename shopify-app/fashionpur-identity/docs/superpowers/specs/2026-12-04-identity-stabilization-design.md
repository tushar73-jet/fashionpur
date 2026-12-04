# FashionPur Identity Stabilization Design

## Intent

Turn the existing draft-only FashionPur Identity embed into a reliable, branded OTP sign-in experience. Shoppers must be able to enter a mobile number, verify the provider-configured OTP, change their number, resend safely, and receive a local Identity session without modifying Razorpay Magic Checkout or the live `Fashionpur Dawn - Launch` theme.

## Goals

- Preserve the existing MSG91 Widget model: browser SDK verification produces a short-lived provider access token; the backend validates it with MSG91 before creating an Identity session.
- Replace the current “Save your bag” utility dialog with the supplied FashionPur two-step sign-in design.
- Keep WhatsApp marketing consent optional and unchecked by default.
- Make shopper-facing errors specific but safe: invalid number, provider unavailable, incorrect or expired OTP, failed resend, and failed session handoff.
- Test the server contracts and client-state behavior that can run without live MSG91 credentials.

## Non-goals

- Publishing or editing `Fashionpur Dawn - Launch`.
- Changing Razorpay Magic Checkout, Shopify checkout, or the native Shopify customer-account implementation.
- Claiming that the custom Identity session is a native Shopify customer session. That compatibility remains an explicit staging verification item.
- Sending WhatsApp marketing messages or changing consent records for unchecked shoppers.

## Chosen approach

Keep the custom vanilla-JS Theme App Extension and MSG91 Widget SDK, then add a small explicit popup state machine:

1. **Number step** validates an E.164-compatible number using the selected country, requests the MSG91 widget code, and switches to the verification step.
2. **Verification step** displays the masked number, supports `Change`, tracks a resend cooldown, accepts only a configured numeric OTP length, and sends the verified access token to the existing secure backend endpoint.
3. **Completion** follows the existing one-time login-handoff URL to set the host-only HttpOnly Identity session cookie.

This retains the existing security boundary and avoids a direct SendOTP API/template flow. The default Widget OTP length will be four digits in the app UI, while the live MSG91 Widget configuration remains the source of truth and must be configured to match before staging verification.

## UX and accessibility

- Desktop: centered dialog. Mobile: bottom sheet with safe-area padding.
- Use labelled mobile and OTP inputs, visible focus styles, a real dialog title, and accessible error/status messages.
- `Change` returns to the editable mobile-number step, clears the stale request ID and code, and stops the resend timer.
- Never display the full mobile number after code dispatch; use a masked representation.
- The Terms and Privacy Policy text must link to Shopify store policy URLs supplied by the embed configuration.

## Release gates

The implementation may be deployed only to the Identity staging app and enabled only in `Magic Checkout - Copy of NEW COLOR DESIGN`. Before any promotion, verify MSG91 Widget credentials and a Fashionpur-approved SMS template, database migration/persistence, session/logout, cart retention, consent evidence, native Shopify account compatibility, Razorpay non-regression, desktop/mobile behavior, and the complete staging OTP flow.
