# FashionPur Identity staging acceptance checklist

## Before enabling the draft theme

- [ ] Deploy the Identity app only to the dedicated HTTPS staging account origin.
- [ ] Configure `OTP_PROVIDER=msg91-widget`, Widget ID, Widget browser token, and the server-only MSG91 auth key in Render.
- [ ] Set the MSG91 Widget to a **4-digit** OTP and configure its approved Fashionpur sender/template. The Widget and Theme App Embed OTP lengths must match.
- [ ] Complete the required MSG91/DLT/KYC approval and verify the received message names Fashionpur rather than an unrelated brand.
- [ ] Apply Prisma migrations to the staging database and set both `DATABASE_URL` and `DIRECT_URL`.
- [ ] Verify the staging account-domain DNS record and allowed storefront origin.

## Staging customer flow

- [ ] On desktop and mobile, the popup opens on the unpublished `Magic Checkout - Copy of NEW COLOR DESIGN` theme only.
- [ ] The number step shows the exact WhatsApp notice before an OTP can be requested, with no WhatsApp consent checkbox, alongside policy copy and a dismiss option.
- [ ] The code step masks the mobile number, accepts exactly four digits, offers Change, and displays a resend cooldown.
- [ ] Change clears the prior OTP request and permits a different number.
- [ ] Resend issues a fresh OTP only after the cooldown.
- [ ] Wrong and expired codes show a customer-safe recovery message.
- [ ] A successful MSG91 verification creates a Fashionpur Identity session, returns to the original page, and exposes no reusable token in the URL or storefront JavaScript.
- [ ] A successful provider verification followed by a failed handoff gives a recoverable sign-in message and creates no partial session.
- [ ] Logout invalidates the Identity session.

## Data, cart, and compatibility

- [ ] A verified login records the exact notice text, source, timestamp and consent version. Verify a prior profile opt-out remains withdrawn after another login.
- [ ] Keep WhatsApp marketing automation disabled until MSG91 and Meta consent policy/configuration have been confirmed by Fashionpur.
- [ ] Session persistence survives a server restart and database persistence is verified against staging Supabase.
- [ ] The cart stays present across login and is associated only with the verified Identity customer.
- [ ] Confirm whether the Identity session also signs into Shopify native customer accounts. Record the result; do not claim compatibility without this test.
- [ ] Run a normal product/cart/checkout path with Razorpay Magic Checkout and record no regression.

## Local quality checks

- [ ] `npm test` passes.
- [ ] `npm run lint` passes.
- [ ] `npm run typecheck` passes.
- [ ] `npm run build` passes.
