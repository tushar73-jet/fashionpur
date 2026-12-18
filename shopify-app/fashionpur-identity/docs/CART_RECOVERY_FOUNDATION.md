# Cart recovery foundation (development only)

This release records cart snapshots and the product line removed from a cart, including the last line removed from an otherwise empty cart. It also writes one idempotent `awaiting_eligibility` record per cart change. It has no scheduler, MSG91 call, WhatsApp API call, template, campaign, or sending code.

A future sender may only promote a record after it atomically verifies all of the following immediately before send:

- the cart has not been converted or cancelled;
- the identity has a currently active WhatsApp marketing opt-in (and no later withdrawal);
- the reminder is still the one unclaimed eligible record for that cart;
- no completed order matches the cart/customer.

`orders/create` and `orders/updated` mark the cart converted and cancel both `pending` and `awaiting_eligibility` recovery records. The schema's `(cartId, kind, status)` uniqueness prevents duplicate waiting records. MSG91's installed Shopify app was not available to inspect in this source snapshot, so no event is sent to it and a custom integration would be required if its documented API/webhook supports this workflow.

Deployment transition: (1) apply this additive migration while old backend instances are still serving—`lineKey` is nullable and the old `(cartId, variantId)` uniqueness remains; (2) deploy the new backend; (3) deploy the theme extension; (4) drain/retire every old backend instance; (5) only then run a separately approved hardening migration to backfill remaining null keys, make `lineKey` non-null, and remove the legacy uniqueness rule. Do **not** combine step 5 with this migration. Once an ordered snapshot has arrived, old frontend snapshots are ignored rather than overwriting it. Cart writes use serializable transactions with retry. If Shopify omits a cart token but the Identity customer can be matched, all of that customer's active unsent reminders are cancelled conservatively. If neither cart token nor identity can be matched, no record can be safely associated; the reminder remains non-sendable and must be blocked by the future sender's final order-state check.

`FASHION10` is intentionally not displayed from this foundation. The custom Fashionpur Identity session is not itself a Shopify customer checkout session; `IdentityCustomer.shopifyCustomerId` is only linked after a verified, unique Shopify-customer match. A shared code must be enforced by Shopify and proven compatible with Razorpay Magic Checkout before it can be promised to a shopper. Until then, logged-in removal uses neutral copy.
