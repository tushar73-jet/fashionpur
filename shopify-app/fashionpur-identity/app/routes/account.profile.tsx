import { Form, isRouteErrorResponse, redirect, useActionData, useLoaderData, useNavigation, useRouteError } from "react-router";
import { assertCsrf, destroyCustomerSession, noStoreHeaders, requireCustomerSession, sessionTokenFromRequest } from "../services/customer-session.server";
import { getIdentityService } from "../services/identity-runtime.server";
import { safeStorefrontReturnPath } from "../services/login-handoff.server";
import { syncAddressToShopify, syncIdentityWithShopify, type ShopifySyncStatus } from "../services/shopify-customer.server";

type ProfileBagItem = {
  title: string;
  quantity: number;
  unitPrice: number | null;
  imageUrl: string | null;
};

type ProfileOrderItem = {
  id: string;
  orderName: string;
  financialStatus: string | null;
  fulfillmentStatus: string | null;
  trackingUrl: string | null;
  totalAmount: number | null;
  currencyCode: string | null;
  orderedAt: string;
};

type ProfileAddressItem = {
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

type SavedNotice = "profile" | "consent" | "address_saved" | "address_deleted" | "address_default";

type ProfileLoaderData = {
  profile: {
    phone: string;
    countryCode: string | null;
    verifiedAt: string;
    name: string | null;
    email: string | null;
    shopifyLinked: boolean;
    marketingConsent: {
      optedInAt: string;
      source: "otp-login" | "cart-exit-popup" | "profile";
      policyVersion: string;
    } | null;
  };
  bag: {
    currencyCode: string | null;
    totalAmount: number | null;
    itemCount: number;
    lastActivityAt: string;
    items: ProfileBagItem[];
  } | null;
  orders: ProfileOrderItem[];
  addresses: ProfileAddressItem[];
  shopifySyncStatus: ShopifySyncStatus;
  csrfToken: string;
  returnPath: string;
  continueShoppingUrl: string;
  storefrontOrigin: string;
  saved: SavedNotice | null;
};

type ProfileActionData = {
  error: string;
  section: "profile" | "consent" | "address" | "logout";
  submittedName?: string;
  submittedEmail?: string;
};

function safeStorefrontOrigin() {
  const configured = process.env.STOREFRONT_ORIGIN?.trim();
  if (!configured) return "https://www.fashionpur.com";
  try {
    const parsed = new URL(configured);
    if (parsed.protocol === "https:" || (process.env.NODE_ENV !== "production" && parsed.protocol === "http:")) {
      return parsed.origin;
    }
  } catch {
    // Fall back to the canonical Fashionpur storefront origin.
  }
  return "https://www.fashionpur.com";
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;|&apos;/g, "'");
}

function safeImageUrl(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.startsWith("//")) return `https:${trimmed}`;
  if (trimmed.startsWith("https://")) return trimmed;
  return null;
}

function formatMoney(amount: number | null, currencyCode: string | null): string | null {
  if (amount == null || !Number.isFinite(amount)) return null;
  const code = currencyCode || "INR";
  try {
    return new Intl.NumberFormat("en-IN", { style: "currency", currency: code, maximumFractionDigits: 2 }).format(amount);
  } catch {
    return `${code} ${amount.toFixed(2)}`;
  }
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric" }).format(date);
}

function profileRedirectPath(returnPath: string, saved: SavedNotice) {
  const params = new URLSearchParams();
  if (returnPath !== "/") params.set("return_to", returnPath);
  params.set("saved", saved);
  return `/account/profile?${params.toString()}`;
}

function parseSavedNotice(value: string | null): SavedNotice | null {
  const allowed: SavedNotice[] = ["profile", "consent", "address_saved", "address_deleted", "address_default"];
  return value && allowed.includes(value as SavedNotice) ? value as SavedNotice : null;
}

function syncStatusLabel(status: ShopifySyncStatus): string {
  if (status === "linked") return "Synced with Shopify";
  if (status === "missing_scopes") return "Access pending";
  if (status === "no_store_session") return "Store auth pending";
  if (status === "ambiguous_match") return "Manual review";
  return "Sync unavailable";
}

export async function loader({ request }: { request: Request }) {
  const service = getIdentityService();
  let session;
  try {
    session = await requireCustomerSession(request, service);
  } catch (error) {
    if (error instanceof Response && error.status === 401) {
      const accept = request.headers.get("accept") ?? "";
      if (accept.includes("text/html")) {
        const returnPath = safeStorefrontReturnPath(new URL(request.url).searchParams.get("return_to"));
        const target = new URL("/", safeStorefrontOrigin());
        target.searchParams.set("identity_login", "1");
        if (returnPath !== "/") target.searchParams.set("return_to", returnPath);
        const headers = noStoreHeaders();
        destroyCustomerSession(request).forEach((cookie) => headers.append("Set-Cookie", cookie));
        return redirect(target.toString(), { headers });
      }
    }
    throw error;
  }
  const { identity, csrfToken } = session;

  const syncResult = await Promise.race([
    syncIdentityWithShopify(identity, service),
    new Promise<{ status: ShopifySyncStatus; shopifyCustomerId: string | null; ordersSynced: number; addressesSynced: number }>((resolve) =>
      setTimeout(() => resolve({ status: identity.shopifyCustomerId ? "linked" : "error", shopifyCustomerId: identity.shopifyCustomerId, ordersSynced: 0, addressesSynced: 0 }), 2500),
    ),
  ]);

  const [bag, orders, addresses] = await Promise.all([
    service.getActiveBag(identity.id),
    service.getOrders(identity.id),
    service.getAddresses(identity.id),
  ]);

  const url = new URL(request.url);
  const returnPath = safeStorefrontReturnPath(url.searchParams.get("return_to"));
  const storefrontOrigin = safeStorefrontOrigin();
  const continueShoppingUrl = new URL(returnPath, storefrontOrigin).toString();
  const saved = parseSavedNotice(url.searchParams.get("saved"));

  const payload: ProfileLoaderData = {
    profile: {
      phone: identity.phone,
      countryCode: identity.countryCode,
      verifiedAt: identity.verifiedAt.toISOString(),
      name: identity.name,
      email: identity.email,
      shopifyLinked: Boolean(syncResult.shopifyCustomerId ?? identity.shopifyCustomerId),
      marketingConsent: identity.marketingConsent
        ? {
            optedInAt: identity.marketingConsent.optedInAt.toISOString(),
            source: identity.marketingConsent.source,
            policyVersion: identity.marketingConsent.policyVersion,
          }
        : null,
    },
    bag: bag
      ? {
          currencyCode: bag.currencyCode,
          totalAmount: bag.totalAmount,
          itemCount: bag.itemCount,
          lastActivityAt: bag.lastActivityAt.toISOString(),
          items: bag.items.map((item) => ({
            ...item,
            title: decodeHtmlEntities(item.title),
          })),
        }
      : null,
    orders: orders.map((order) => ({
      id: order.id,
      orderName: order.orderName,
      financialStatus: order.financialStatus,
      fulfillmentStatus: order.fulfillmentStatus,
      trackingUrl: order.trackingUrl,
      totalAmount: order.totalAmount,
      currencyCode: order.currencyCode,
      orderedAt: order.orderedAt.toISOString(),
    })),
    addresses,
    shopifySyncStatus: syncResult.status,
    csrfToken,
    returnPath,
    continueShoppingUrl,
    storefrontOrigin,
    saved,
  };

  const headers = noStoreHeaders();
  headers.set("content-type", "application/json");
  return new Response(JSON.stringify(payload), { headers });
}

export async function action({ request }: { request: Request }) {
  const service = getIdentityService();
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  const returnPath = safeStorefrontReturnPath(String(form.get("returnPath") ?? ""));

  if (intent === "logout") {
    const existingSession = await service.getSession(sessionTokenFromRequest(request));
    if (existingSession) {
      assertCsrf(String(form.get("csrf") ?? ""), existingSession.csrfToken);
      await service.destroySession(sessionTokenFromRequest(request));
    }
    const headers = noStoreHeaders();
    destroyCustomerSession(request).forEach((cookie) => headers.append("Set-Cookie", cookie));
    const target = new URL("/", safeStorefrontOrigin());
    target.searchParams.set("identity_logged_out", "1");
    return redirect(target.toString(), { headers });
  }

  const session = await requireCustomerSession(request, service);
  assertCsrf(String(form.get("csrf") ?? ""), session.csrfToken);

  if (intent === "profile") {
    const name = String(form.get("name") ?? "");
    const email = String(form.get("email") ?? "");
    try {
      await service.updateProfile(session.identity.id, { name, email });
      return redirect(profileRedirectPath(returnPath, "profile"), { headers: noStoreHeaders() });
    } catch (error) {
      const headers = noStoreHeaders();
      headers.set("content-type", "application/json");
      return new Response(
        JSON.stringify({
          error: error instanceof Error ? error.message : "Could not save your profile details.",
          section: "profile",
          submittedName: name,
          submittedEmail: email,
        } satisfies ProfileActionData),
        { status: 400, headers },
      );
    }
  }

  if (intent === "consent") {
    await service.updateMarketingConsent(session.identity.id, form.get("marketingConsent") === "on");
    return redirect(profileRedirectPath(returnPath, "consent"), { headers: noStoreHeaders() });
  }

  if (intent === "address_save") {
    try {
      const savedAddress = await service.saveAddress(session.identity.id, {
        recipientName: String(form.get("recipientName") ?? ""),
        phone: String(form.get("phone") ?? ""),
        address1: String(form.get("address1") ?? ""),
        address2: String(form.get("address2") ?? ""),
        city: String(form.get("city") ?? ""),
        province: String(form.get("province") ?? ""),
        postalCode: String(form.get("postalCode") ?? ""),
        countryCode: String(form.get("countryCode") ?? "IN"),
        isDefault: form.get("isDefault") === "on",
      });
      await syncAddressToShopify(session.identity, savedAddress, "upsert").catch(() => null);
      return redirect(profileRedirectPath(returnPath, "address_saved"), { headers: noStoreHeaders() });
    } catch (error) {
      const headers = noStoreHeaders();
      headers.set("content-type", "application/json");
      return new Response(
        JSON.stringify({
          error: error instanceof Error ? error.message : "Could not save address.",
          section: "address",
        } satisfies ProfileActionData),
        { status: 400, headers },
      );
    }
  }

  if (intent === "address_delete") {
    const addressId = String(form.get("addressId") ?? "");
    const existing = (await service.getAddresses(session.identity.id)).find((item) => item.id === addressId);
    await service.deleteAddress(session.identity.id, addressId);
    if (existing) await syncAddressToShopify(session.identity, existing, "delete").catch(() => null);
    return redirect(profileRedirectPath(returnPath, "address_deleted"), { headers: noStoreHeaders() });
  }

  if (intent === "address_default") {
    const addressId = String(form.get("addressId") ?? "");
    await service.setDefaultAddress(session.identity.id, addressId);
    const updated = (await service.getAddresses(session.identity.id)).find((item) => item.id === addressId);
    if (updated) await syncAddressToShopify(session.identity, updated, "default").catch(() => null);
    return redirect(profileRedirectPath(returnPath, "address_default"), { headers: noStoreHeaders() });
  }

  throw new Response("Not found", { status: 404, headers: noStoreHeaders() });
}

export default function Profile() {
  const data = useLoaderData() as ProfileLoaderData;
  const actionData = useActionData() as ProfileActionData | undefined;
  const navigation = useNavigation();
  const activeIntent = navigation.state !== "idle" ? String(navigation.formData?.get("intent") ?? "") : "";

  const { profile, bag, orders, addresses, shopifySyncStatus, csrfToken, returnPath, continueShoppingUrl, storefrontOrigin, saved } = data;
  const bagHref = new URL("/cart", storefrontOrigin).toString();
  const contactHref = new URL("/pages/contact-us", storefrontOrigin).toString();
  const faqHref = new URL("/pages/frequently-asked-questions-faqs", storefrontOrigin).toString();
  const shippingHref = new URL("/policies/shipping-policy", storefrontOrigin).toString();
  const refundHref = new URL("/policies/refund-policy", storefrontOrigin).toString();
  const privacyHref = new URL("/policies/privacy-policy", storefrontOrigin).toString();
  const termsHref = new URL("/policies/terms-of-service", storefrontOrigin).toString();

  const greeting = profile.name ? `Welcome back, ${profile.name}` : "Your Fashionpur Account";
  const verifiedDate = formatDate(profile.verifiedAt);
  const bagTotal = bag ? formatMoney(bag.totalAmount, bag.currencyCode) : null;
  const optedIn = Boolean(profile.marketingConsent);

  return (
    <div className="fp-account">
      <header className="fp-account__topbar">
        <div className="fp-account__topbar-inner">
          <a className="fp-account__brand" href={storefrontOrigin}>
            <span className="fp-account__wordmark">FASHIONPUR</span>
            <span className="fp-account__eyebrow">Customer Account</span>
          </a>
          <div className="fp-account__topbar-actions">
            <a className="fp-btn fp-btn--primary" href={continueShoppingUrl}>
              Continue shopping
            </a>
            <Form method="post" reloadDocument>
              <input type="hidden" name="intent" value="logout" />
              <input type="hidden" name="csrf" value={csrfToken} />
              <input type="hidden" name="returnPath" value={returnPath} />
              <button className="fp-btn fp-btn--ghost" type="submit" disabled={activeIntent === "logout"}>
                {activeIntent === "logout" ? "Logging out…" : "Log out"}
              </button>
            </Form>
          </div>
        </div>
      </header>

      <main className="fp-account__main">
        <section className="fp-hero" aria-labelledby="profile-title">
          <div className="fp-hero__copy">
            <p className="fp-kicker">VERIFIED IDENTITY</p>
            <h1 id="profile-title" className="fp-hero__title">{greeting}</h1>
            <p className="fp-hero__subtitle">
              Manage your contact details, delivery addresses, saved bag, and WhatsApp preferences in one place.
            </p>
          </div>
          <div className="fp-hero__badge-wrap">
            <div className="fp-verified-pill">
              <span className="fp-verified-dot" aria-hidden="true" />
              <div>
                <p className="fp-verified-label">Verified mobile</p>
                <p className="fp-verified-number">{profile.phone}</p>
              </div>
            </div>
            {verifiedDate ? <p className="fp-hero__meta">OTP verified on {verifiedDate}</p> : null}
          </div>
        </section>

        <div className="fp-grid">
          <div className="fp-column">
            <section className="fp-card" aria-labelledby="personal-details-heading">
              <div className="fp-card__header">
                <div>
                  <p className="fp-card__eyebrow">PROFILE</p>
                  <h2 id="personal-details-heading">Personal details</h2>
                </div>
                <span className="fp-chip">Mobile verified</span>
              </div>

              <div className="fp-readonly-field">
                <span className="fp-field-label">Primary mobile number</span>
                <span className="fp-readonly-value">{profile.phone}</span>
              </div>

              {saved === "profile" && !actionData?.error ? (
                <p className="fp-alert fp-alert--success" role="status">Your personal details have been saved.</p>
              ) : null}
              {actionData?.section === "profile" && actionData.error ? (
                <p className="fp-alert fp-alert--error" role="alert">{actionData.error}</p>
              ) : null}

              <Form method="post" className="fp-form">
                <input type="hidden" name="intent" value="profile" />
                <input type="hidden" name="csrf" value={csrfToken} />
                <input type="hidden" name="returnPath" value={returnPath} />

                <div className="fp-form__row">
                  <label className="fp-field">
                    <span className="fp-field-label">Full name <span className="fp-optional">(optional)</span></span>
                    <input
                      name="name"
                      type="text"
                      maxLength={120}
                      placeholder="Enter your name"
                      defaultValue={actionData?.submittedName ?? profile.name ?? ""}
                      autoComplete="name"
                    />
                  </label>

                  <label className="fp-field">
                    <span className="fp-field-label">Email address <span className="fp-optional">(optional, unverified)</span></span>
                    <input
                      name="email"
                      type="email"
                      placeholder="you@example.com"
                      defaultValue={actionData?.submittedEmail ?? profile.email ?? ""}
                      autoComplete="email"
                    />
                  </label>
                </div>

                <div className="fp-form__footer">
                  <p className="fp-muted">Saved to your Fashionpur Identity profile. Leave blank anytime to clear.</p>
                  <button className="fp-btn fp-btn--primary" type="submit" disabled={activeIntent === "profile"}>
                    {activeIntent === "profile" ? "Saving…" : "Save details"}
                  </button>
                </div>
              </Form>
            </section>

            <section className="fp-card" aria-labelledby="orders-heading">
              <div className="fp-card__header">
                <div>
                  <p className="fp-card__eyebrow">PURCHASES</p>
                  <h2 id="orders-heading">Orders &amp; tracking</h2>
                </div>
                <span className={`fp-chip ${shopifySyncStatus === "linked" ? "" : "fp-chip--muted"}`}>
                  {orders.length > 0 ? `${orders.length} ${orders.length === 1 ? "order" : "orders"}` : syncStatusLabel(shopifySyncStatus)}
                </span>
              </div>

              {orders.length > 0 ? (
                <ul className="fp-order-list">
                  {orders.map((order) => {
                    const orderTotal = formatMoney(order.totalAmount, order.currencyCode);
                    const safeTrack = order.trackingUrl && order.trackingUrl.startsWith("https://") ? order.trackingUrl : null;
                    return (
                      <li key={order.id} className="fp-order-item">
                        <div className="fp-order-item__top">
                          <div>
                            <p className="fp-order-item__name">{order.orderName}</p>
                            <p className="fp-muted">Placed on {formatDate(order.orderedAt)}</p>
                          </div>
                          {orderTotal ? <span className="fp-order-item__total">{orderTotal}</span> : null}
                        </div>
                        <div className="fp-order-item__meta">
                          {order.financialStatus ? <span className="fp-chip fp-chip--muted">{order.financialStatus.replace(/_/g, " ")}</span> : null}
                          {order.fulfillmentStatus ? <span className="fp-chip">{order.fulfillmentStatus.replace(/_/g, " ")}</span> : null}
                          {safeTrack ? <a className="fp-link" href={safeTrack} target="_blank" rel="noreferrer">Track order →</a> : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <div className="fp-empty">
                  <p className="fp-empty__title">No synced orders available yet</p>
                  <p className="fp-empty__body">
                    {shopifySyncStatus === "linked"
                      ? "Your verified mobile number is linked to your Fashionpur customer record, and no orders were found for this number yet."
                      : shopifySyncStatus === "missing_scopes"
                        ? "Shopify order history requires protected customer-data / read_orders approval before orders can sync automatically. Razorpay Magic Checkout remains unchanged."
                        : "Signing in with OTP verifies your mobile number for Fashionpur Identity (separate from native Shopify checkout sessions). Orders will sync here once store authorization and protected customer-data access are active."}
                  </p>
                  <div className="fp-empty__actions">
                    <a className="fp-link" href={contactHref}>Need help with an existing order? Contact Fashionpur Care →</a>
                  </div>
                </div>
              )}
            </section>

            <section className="fp-card" aria-labelledby="addresses-heading">
              <div className="fp-card__header">
                <div>
                  <p className="fp-card__eyebrow">DELIVERY</p>
                  <h2 id="addresses-heading">Saved addresses</h2>
                </div>
                <span className={`fp-chip ${profile.shopifyLinked ? "" : "fp-chip--muted"}`}>
                  {addresses.length > 0 ? `${addresses.length} saved` : profile.shopifyLinked ? "None saved" : "Identity only"}
                </span>
              </div>

              {saved === "address_saved" ? <p className="fp-alert fp-alert--success" role="status">Delivery address saved.</p> : null}
              {saved === "address_deleted" ? <p className="fp-alert fp-alert--success" role="status">Address removed.</p> : null}
              {saved === "address_default" ? <p className="fp-alert fp-alert--success" role="status">Default address updated.</p> : null}
              {actionData?.section === "address" && actionData.error ? (
                <p className="fp-alert fp-alert--error" role="alert">{actionData.error}</p>
              ) : null}

              {addresses.length > 0 ? (
                <ul className="fp-address-list">
                  {addresses.map((addr) => (
                    <li key={addr.id} className="fp-address-item">
                      <div className="fp-address-item__head">
                        <strong>{addr.recipientName}</strong>
                        {addr.isDefault ? <span className="fp-chip">Default</span> : null}
                      </div>
                      <p className="fp-address-item__lines">
                        {addr.address1}{addr.address2 ? `, ${addr.address2}` : ""}<br />
                        {addr.city}{addr.province ? `, ${addr.province}` : ""} {addr.postalCode}, {addr.countryCode}
                        {addr.phone ? <><br />{addr.phone}</> : null}
                      </p>
                      <div className="fp-address-item__actions">
                        {!addr.isDefault ? (
                          <Form method="post">
                            <input type="hidden" name="intent" value="address_default" />
                            <input type="hidden" name="csrf" value={csrfToken} />
                            <input type="hidden" name="returnPath" value={returnPath} />
                            <input type="hidden" name="addressId" value={addr.id} />
                            <button className="fp-link-btn" type="submit">Set as default</button>
                          </Form>
                        ) : null}
                        <Form method="post">
                          <input type="hidden" name="intent" value="address_delete" />
                          <input type="hidden" name="csrf" value={csrfToken} />
                          <input type="hidden" name="returnPath" value={returnPath} />
                          <input type="hidden" name="addressId" value={addr.id} />
                          <button className="fp-link-btn fp-link-btn--danger" type="submit">Remove</button>
                        </Form>
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="fp-empty fp-empty--compact">
                  <p className="fp-empty__title">No saved addresses yet</p>
                  <p className="fp-empty__body">
                    {profile.shopifyLinked
                      ? "Add a delivery address below to save it to your Fashionpur and Shopify customer profile."
                      : "Save your preferred delivery address below. Shopify customer sync activates automatically once store authorization and customer scopes are approved."}
                  </p>
                </div>
              )}

              <details className="fp-address-toggle">
                <summary className="fp-link">+ Add a delivery address</summary>
                <Form method="post" className="fp-form fp-address-form">
                  <input type="hidden" name="intent" value="address_save" />
                  <input type="hidden" name="csrf" value={csrfToken} />
                  <input type="hidden" name="returnPath" value={returnPath} />
                  <div className="fp-form__row">
                    <label className="fp-field">
                      <span className="fp-field-label">Recipient name</span>
                      <input name="recipientName" type="text" required maxLength={120} placeholder="Full name" />
                    </label>
                    <label className="fp-field">
                      <span className="fp-field-label">Delivery phone <span className="fp-optional">(optional)</span></span>
                      <input name="phone" type="tel" placeholder="+91 9876543210" />
                    </label>
                  </div>
                  <label className="fp-field">
                    <span className="fp-field-label">Address line 1</span>
                    <input name="address1" type="text" required maxLength={200} placeholder="House no., building, street" />
                  </label>
                  <label className="fp-field">
                    <span className="fp-field-label">Address line 2 <span className="fp-optional">(optional)</span></span>
                    <input name="address2" type="text" maxLength={200} placeholder="Landmark, locality" />
                  </label>
                  <div className="fp-form__row">
                    <label className="fp-field">
                      <span className="fp-field-label">City</span>
                      <input name="city" type="text" required maxLength={100} />
                    </label>
                    <label className="fp-field">
                      <span className="fp-field-label">State / Province</span>
                      <input name="province" type="text" maxLength={100} placeholder="e.g. DL, MH, UP" />
                    </label>
                  </div>
                  <div className="fp-form__row">
                    <label className="fp-field">
                      <span className="fp-field-label">Postal / PIN code</span>
                      <input name="postalCode" type="text" required maxLength={20} />
                    </label>
                    <label className="fp-field">
                      <span className="fp-field-label">Country code</span>
                      <input name="countryCode" type="text" required maxLength={2} defaultValue={profile.countryCode || "IN"} />
                    </label>
                  </div>
                  <div className="fp-consent-box">
                    <input id="fp-address-default" name="isDefault" type="checkbox" defaultChecked={addresses.length === 0} />
                    <label htmlFor="fp-address-default">
                      Set as default delivery address
                    </label>
                  </div>
                  <button className="fp-btn fp-btn--secondary" type="submit" disabled={activeIntent === "address_save"}>
                    {activeIntent === "address_save" ? "Saving address…" : "Save address"}
                  </button>
                </Form>
              </details>
            </section>
          </div>

          <aside className="fp-column">
            <section className="fp-card" aria-labelledby="bag-heading">
              <div className="fp-card__header">
                <div>
                  <p className="fp-card__eyebrow">BAG</p>
                  <h2 id="bag-heading">Shopping bag</h2>
                </div>
                {bag ? <span className="fp-chip">{bag.itemCount} {bag.itemCount === 1 ? "item" : "items"}</span> : null}
              </div>

              {bag ? (
                <div className="fp-bag">
                  <ul className="fp-bag__list">
                    {bag.items.map((item, index) => {
                      const img = safeImageUrl(item.imageUrl);
                      const linePrice = formatMoney(item.unitPrice, bag.currencyCode);
                      return (
                        <li key={`${item.title}-${index}`} className="fp-bag__item">
                          {img ? <img className="fp-bag__thumb" src={img} alt={item.title} loading="lazy" /> : <div className="fp-bag__thumb fp-bag__thumb--placeholder" aria-hidden="true">FP</div>}
                          <div className="fp-bag__info">
                            <p className="fp-bag__title">{item.title}</p>
                            <p className="fp-bag__meta">
                              Qty {item.quantity}{linePrice ? ` · ${linePrice}` : ""}
                            </p>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                  <div className="fp-bag__summary">
                    <div>
                      <span className="fp-field-label">Estimated bag total</span>
                      <p className="fp-bag__total">{bagTotal ?? `${bag.itemCount} items`}</p>
                    </div>
                    <a className="fp-btn fp-btn--primary" href={bagHref}>View bag on store</a>
                  </div>
                </div>
              ) : (
                <div className="fp-empty">
                  <p className="fp-empty__title">Your saved bag is empty</p>
                  <p className="fp-empty__body">
                    Items added to your bag while signed in on Fashionpur will stay linked to your account.
                  </p>
                  <div className="fp-empty__actions">
                    <a className="fp-btn fp-btn--secondary" href={continueShoppingUrl}>Explore new arrivals</a>
                  </div>
                </div>
              )}
            </section>

            <section className="fp-card" aria-labelledby="whatsapp-heading">
              <div className="fp-card__header">
                <div>
                  <p className="fp-card__eyebrow">PREFERENCES</p>
                  <h2 id="whatsapp-heading">WhatsApp updates</h2>
                </div>
                <span className={`fp-chip ${optedIn ? "" : "fp-chip--muted"}`}>
                  {optedIn ? "Opted in" : "Not subscribed"}
                </span>
              </div>

              {saved === "consent" ? (
                <p className="fp-alert fp-alert--success" role="status">
                  {optedIn ? "WhatsApp updates enabled for your verified number." : "You have opted out of WhatsApp marketing updates."}
                </p>
              ) : null}

              <Form method="post" className="fp-form">
                <input type="hidden" name="intent" value="consent" />
                <input type="hidden" name="csrf" value={csrfToken} />
                <input type="hidden" name="returnPath" value={returnPath} />

                <div className="fp-consent-box">
                  <input
                    id="fp-whatsapp-consent"
                    name="marketingConsent"
                    type="checkbox"
                    defaultChecked={optedIn}
                  />
                  <label htmlFor="fp-whatsapp-consent">
                    Receive Fashionpur offers &amp; restocks on WhatsApp
                    <small>Optional. Uncheck and save at any time to opt out.</small>
                  </label>
                </div>

                {profile.marketingConsent ? (
                  <p className="fp-muted">
                    Consent recorded on {formatDate(profile.marketingConsent.optedInAt)} via {profile.marketingConsent.source === "otp-login" ? "OTP sign-in" : profile.marketingConsent.source === "cart-exit-popup" ? "cart exit popup" : "profile settings"} (policy {profile.marketingConsent.policyVersion}).
                  </p>
                ) : (
                  <p className="fp-muted">You are currently not subscribed to promotional WhatsApp messages.</p>
                )}

                <button className="fp-btn fp-btn--secondary fp-btn--full" type="submit" disabled={activeIntent === "consent"}>
                  {activeIntent === "consent" ? "Updating…" : "Save WhatsApp preference"}
                </button>
              </Form>
            </section>

            <section className="fp-card" aria-labelledby="help-heading">
              <div className="fp-card__header">
                <div>
                  <p className="fp-card__eyebrow">SUPPORT &amp; PRIVACY</p>
                  <h2 id="help-heading">Help &amp; policies</h2>
                </div>
              </div>

              <ul className="fp-help-list">
                <li><a href={contactHref}>Contact Fashionpur Care</a></li>
                <li><a href={faqHref}>Frequently asked questions</a></li>
                <li><a href={shippingHref}>Shipping policy</a></li>
                <li><a href={refundHref}>Return &amp; refund policy</a></li>
                <li><a href={privacyHref}>Privacy policy</a></li>
                <li><a href={termsHref}>Terms of service</a></li>
              </ul>

              <div className="fp-support-meta">
                <p>Email: <a href="mailto:fashionpurindia@gmail.com">fashionpurindia@gmail.com</a></p>
                <p>Phone: <a href="tel:+919873186107">+91 9873186107</a></p>
              </div>

              <div className="fp-logout-panel">
                <a className="fp-btn fp-btn--primary fp-btn--full" href={continueShoppingUrl}>
                  Continue shopping
                </a>
                <Form method="post" reloadDocument>
                  <input type="hidden" name="intent" value="logout" />
                  <input type="hidden" name="csrf" value={csrfToken} />
                  <input type="hidden" name="returnPath" value={returnPath} />
                  <button className="fp-btn fp-btn--ghost fp-btn--full" type="submit" disabled={activeIntent === "logout"}>
                    {activeIntent === "logout" ? "Logging out…" : "Log out of Fashionpur"}
                  </button>
                </Form>
              </div>
            </section>
          </aside>
        </div>
      </main>
    </div>
  );
}

export function ErrorBoundary() {
  const error = useRouteError();
  const isUnauth = isRouteErrorResponse(error) && error.status === 401;
  return (
    <div className="fp-account-page">
      <header className="fp-topbar">
        <div className="fp-topbar__inner">
          <a className="fp-brand" href="https://www.fashionpur.com">
            <span className="fp-brand__mark">FASHIONPUR</span>
            <span className="fp-brand__sub">My Account</span>
          </a>
        </div>
      </header>
      <main className="fp-main" style={{ maxWidth: "560px" }}>
        <section className="fp-card">
          <p className="fp-card__eyebrow">{isUnauth ? "SIGN IN REQUIRED" : "ACCOUNT UNAVAILABLE"}</p>
          <h1 style={{ marginTop: "6px" }}>
            {isUnauth ? "Please sign in with your mobile number" : "Something went wrong"}
          </h1>
          <p className="fp-muted">
            {isUnauth
              ? "Your Fashionpur session has expired or you are not signed in yet. Return to the storefront and sign in using OTP."
              : "We could not load your profile right now. Please try again in a moment."}
          </p>
          <div style={{ marginTop: "18px" }}>
            <a className="fp-btn fp-btn--primary" href="https://www.fashionpur.com">
              Return to Fashionpur
            </a>
          </div>
        </section>
      </main>
    </div>
  );
}
