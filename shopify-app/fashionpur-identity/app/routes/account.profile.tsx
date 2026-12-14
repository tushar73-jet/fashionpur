import { Form, redirect, useActionData, useLoaderData, useNavigation } from "react-router";
import { assertCsrf, destroyCustomerSession, noStoreHeaders, requireCustomerSession, sessionTokenFromRequest } from "../services/customer-session.server";
import { getIdentityService } from "../services/identity-runtime.server";
import { safeStorefrontReturnPath } from "../services/login-handoff.server";

type ProfileBagItem = {
  title: string;
  quantity: number;
  unitPrice: number | null;
  imageUrl: string | null;
};

type ProfileLoaderData = {
  profile: {
    phone: string;
    countryCode: string | null;
    verifiedAt: string;
    name: string | null;
    email: string | null;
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
  csrfToken: string;
  returnPath: string;
  continueShoppingUrl: string;
  storefrontOrigin: string;
  saved: "profile" | "consent" | null;
};

type ProfileActionData = {
  error: string;
  section: "profile" | "consent" | "logout";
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

function profileRedirectPath(returnPath: string, saved: "profile" | "consent") {
  const params = new URLSearchParams();
  if (returnPath !== "/") params.set("return_to", returnPath);
  params.set("saved", saved);
  return `/account/profile?${params.toString()}`;
}

export async function loader({ request }: { request: Request }) {
  const service = getIdentityService();
  const { identity, csrfToken } = await requireCustomerSession(request, service);
  const bag = await service.getActiveBag(identity.id);
  const url = new URL(request.url);
  const returnPath = safeStorefrontReturnPath(url.searchParams.get("return_to"));
  const storefrontOrigin = safeStorefrontOrigin();
  const continueShoppingUrl = new URL(returnPath, storefrontOrigin).toString();
  const savedParam = url.searchParams.get("saved");
  const saved = savedParam === "profile" || savedParam === "consent" ? savedParam : null;

  const payload: ProfileLoaderData = {
    profile: {
      phone: identity.phone,
      countryCode: identity.countryCode,
      verifiedAt: identity.verifiedAt.toISOString(),
      name: identity.name,
      email: identity.email,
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
  const session = await requireCustomerSession(request, service);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  const returnPath = safeStorefrontReturnPath(String(form.get("returnPath") ?? ""));
  assertCsrf(String(form.get("csrf") ?? ""), session.csrfToken);

  if (intent === "logout") {
    await service.destroySession(sessionTokenFromRequest(request));
    const headers = noStoreHeaders();
    headers.append("Set-Cookie", destroyCustomerSession());
    return redirect("/account/login", { headers });
  }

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

  throw new Response("Not found", { status: 404, headers: noStoreHeaders() });
}

export default function Profile() {
  const data = useLoaderData() as ProfileLoaderData;
  const actionData = useActionData() as ProfileActionData | undefined;
  const navigation = useNavigation();
  const activeIntent = navigation.state !== "idle" ? String(navigation.formData?.get("intent") ?? "") : "";

  const { profile, bag, csrfToken, returnPath, continueShoppingUrl, storefrontOrigin, saved } = data;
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
            <Form method="post">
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
              Manage your contact details, communication preferences, and saved shopping bag in one place.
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
                  <p className="fp-muted">Saved only to your Fashionpur Identity profile. Leave blank anytime to clear.</p>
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
                <span className="fp-chip fp-chip--muted">Sync pending</span>
              </div>
              <div className="fp-empty">
                <p className="fp-empty__title">No synced orders available yet</p>
                <p className="fp-empty__body">
                  Signing in with OTP verifies your mobile number for Fashionpur Identity, which does not automatically
                  create a Shopify customer session. Order history and shipment tracking will appear here once Shopify
                  protected customer-data approval, order webhooks, and Shopify customer linkage are enabled. Razorpay
                  Magic Checkout remains unchanged.
                </p>
                <div className="fp-empty__actions">
                  <a className="fp-link" href={contactHref}>Need help with an existing order? Contact Fashionpur Care →</a>
                </div>
              </div>
            </section>

            <section className="fp-card" aria-labelledby="addresses-heading">
              <div className="fp-card__header">
                <div>
                  <p className="fp-card__eyebrow">DELIVERY</p>
                  <h2 id="addresses-heading">Saved addresses</h2>
                </div>
                <span className="fp-chip fp-chip--muted">Sync pending</span>
              </div>
              <div className="fp-empty">
                <p className="fp-empty__title">No saved addresses synced yet</p>
                <p className="fp-empty__body">
                  Saved delivery addresses will appear here after Shopify customer linkage and address sync are authorized.
                  You can enter or confirm your delivery address directly during checkout.
                </p>
              </div>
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
                <Form method="post">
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
