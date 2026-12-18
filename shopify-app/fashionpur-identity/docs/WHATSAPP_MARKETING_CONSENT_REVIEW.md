# WhatsApp marketing consent review — 2026-12-18

The login popup now presents this notice before an OTP is requested:

> By continuing, you agree to receive Fashionpur cart reminders and offers on WhatsApp. You can opt out anytime.

After a successful MSG91 OTP verification, the Identity service writes the server-owned
text, version `2026-12-18-login-whatsapp-notice-v1`, timestamp, and source. It retains
old rows and does not reactivate a customer whose latest marketing preference is withdrawn.
A login after withdrawal writes `notice_presented` solely as audit evidence, not an opt-in.

## Provider review

- MSG91 says WhatsApp marketing should use explicit customer opt-in and provides opt-in/
  opt-out management guidance. Its public materials do not clearly confirm that a website
  login acknowledgement without a dedicated checkbox is accepted for Fashionpur's MSG91
  WhatsApp configuration. Ask the assigned MSG91 account/support contact to confirm the
  exact capture pattern, template category, and opt-out workflow for this WABA.
- Meta's public WhatsApp Business Platform overview identifies separate WhatsApp marketing
  APIs and WABA eligibility/onboarding states. It does not confirm that this specific
  storefront login pattern is sufficient for the Fashionpur WABA. Verify the WABA's
  marketing API eligibility/onboarding state and approved template policy in Meta Business
  Manager before messaging.

## Operational decision

Do **not** enable WhatsApp marketing automation, cart reminders, campaigns, or customer
messages from this consent data until both confirmations are recorded. The current code
contains no WhatsApp sender, MSG91 WhatsApp campaign call, or Meta message call.
