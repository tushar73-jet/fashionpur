(() => {
  const DISMISS = "fashionpur_identity_cart_dismissed_until_v2";
  const AUTH_HINT = "fashionpur_identity_auth_hint";
  const CHANNEL_NAME = "fashionpur_identity_sync";
  const ACCOUNT_CONTROL = "#customer_login_link, a[href='/account'], a[href^='/account?'], a[href='/account/login'], a[href^='/account/login?'], .fp-mobile-nav a[href^='/account']";
  const CHECKOUT_CONTROL = "#checkout, [name='checkout'], .cart__checkout-button, a[href*='/checkout'], button[data-checkout], [id*='magic'], [class*='magic'], [id*='razorpay'], [class*='razorpay'], shopify-accelerated-checkout, shopify-accelerated-checkout-cart";
  const CART_DRAWER_SELECTOR = "cart-drawer[open], cart-drawer.active, .cart-drawer.is-open, .cart-drawer.active, #CartDrawer.is-open, #CartDrawer.active";
  const CART_CONTAINER_SELECTOR = "#main-cart-items, cart-items, cart-drawer, #CartDrawer, .cart-drawer, cart-notification, form[action*='/cart']";
  const CART_REMOVE_CONTROL = "cart-remove-button a, cart-remove-button button, cart-remove-button, .cart-remove-button, [data-cart-remove], a[href*='/cart/change'][href*='quantity=0']";
  const CAPTCHA_CONTAINER_ID = "fashionpur-msg91-captcha";
  const FALLBACK_LOGO_URL = "https://www.fashionpur.com/cdn/shop/t/23/assets/fashionpur-logo-transparent.png";
  const host = document.querySelector("fashionpur-identity");
  const popupState = window.FashionpurIdentityPopupState;
  if (!host || !popupState) return;

  const parseFlag = (value, fallback = true) => value == null || value === "" ? fallback : value !== "false";
  const parseNonNegative = (value, fallback) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  };
  const resolveUiVariant = () => {
    const configured = host.dataset.uiVariant;
    if (configured === "nykaa" || configured === "classic") return configured;
    if (configured === "auto") {
      const role = window.Shopify?.theme?.role;
      return role && role !== "main" ? "nykaa" : "classic";
    }
    return "classic";
  };

  const uiVariant = resolveUiVariant();
  const isNykaaUi = uiVariant === "nykaa";
  const endpoint = host.dataset.cartEndpoint;
  const accountUrl = host.dataset.accountUrl;
  const delay = parseNonNegative(host.dataset.delay, popupState.DEFAULT_CART_DELAY_SECONDS * 1000);
  const dismissDays = Math.max(1, parseNonNegative(host.dataset.cartPopupDismissDays, popupState.DEFAULT_DISMISS_DAYS));
  const dismissDurationMs = dismissDays * 86400000;
  const otpLength = Number(host.dataset.otpLength || popupState.DEFAULT_OTP_LENGTH);
  const cartPopupEnabled = parseFlag(host.dataset.cartPopupEnabled, true);
  const cartPopupDesktop = parseFlag(host.dataset.cartPopupDesktop, true);
  const cartPopupMobile = parseFlag(host.dataset.cartPopupMobile, true);
  const cartPopupExitIntent = parseFlag(host.dataset.cartPopupExitIntent, true);
  const cartHeading = host.dataset.cartPopupHeading || popupState.DEFAULT_CART_HEADING;
  const cartDescription = host.dataset.cartPopupDescription || (isNykaaUi ? popupState.NYKAA_CART_DESCRIPTION : popupState.DEFAULT_CART_DESCRIPTION);
  const testPopup = new URLSearchParams(location.search).has("identity_popup_test") || new URLSearchParams(location.search).has("identity_widget_test");

  let cart, requestId, phone, widgetConfig, widgetLoading, widgetInitializationError, captchaDirty = false;
  let resendUntil = 0, resendCount = 0, resendTimer, storefrontAuthenticated = false, sessionChecked = false, authStatus = "checking", otpState = "idle", opener;
  let sessionCheckInFlight = null, lastSessionCheckAt = 0, accountClickInFlight = false;
  let popupContext = "login", checkoutInProgress = false, autoTriggered = false, scheduledCartTimer = null, captureDebounceTimer = null;
  let pendingAbandonedAction = null, pendingAutoTrigger = null, bypassClickForElement = null, cartPageEnteredAt = Date.now(), sessionUnavailableRetries = 0;
  let lastSyncedSignature = "", lastClaimedCartToken = "", syncInFlight = null, cartReadInFlight = null;
  const claimCurrentCartIfAuthenticated = (snapshot) => {
    if (!storefrontAuthenticated || !accountUrl || !snapshot?.token || cartItemCount(snapshot) <= 0) return;
    if (lastClaimedCartToken === snapshot.token) return;
    const token = snapshot.token;
    fetch(new URL("/account/api/cart/claim", accountUrl).toString(), {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cartToken: token, cartClaimSecret: secretFor(token) }),
    }).then((res) => { if (res.ok) lastClaimedCartToken = token; }).catch(() => {});
  };
  const cartClaimSecrets = new Map();
  const broadcast = typeof BroadcastChannel === "function" ? new BroadcastChannel(CHANNEL_NAME) : null;

  const isCartPage = () => /^\/cart\/?$/.test(location.pathname);
  const isCartDrawerOpen = () => Boolean(document.querySelector?.(CART_DRAWER_SELECTOR));
  const isMobileViewport = () => Boolean(window.matchMedia?.("(pointer: coarse)")?.matches || window.innerWidth < 768);
  const dismissalUntil = () => { try { return Number(localStorage.getItem(DISMISS) || 0); } catch { return 0; } };
  const isSuppressed = () => !testPopup && Date.now() < dismissalUntil();
  const hasAuthHint = () => { try { return localStorage.getItem(AUTH_HINT) === "1"; } catch { return false; } };
  const setAuthHint = (isAuth) => { try { if (isAuth) localStorage.setItem(AUTH_HINT, "1"); else localStorage.removeItem(AUTH_HINT); } catch { /* Ignore storage restrictions. */ } };
  const cartItemCount = (value = cart) => Number(value?.item_count ?? (Array.isArray(value?.items) ? value.items.reduce((sum, item) => sum + Number(item?.quantity || 0), 0) : 0));
  const domCartItemCount = () => document.querySelectorAll?.("#main-cart-items .cart-item, cart-items .cart-item, cart-items tr[id^='CartItem-'], cart-drawer .cart-item, cart-remove-button, .cart-remove-button")?.length || 0;
  const effectiveCartItemCount = () => cart ? cartItemCount(cart) : domCartItemCount();
  const recordEvent = (event, detail = {}) => {
    const safeDetail = { context: detail.context || popupContext, surface: detail.surface || (isCartDrawerOpen() ? "drawer" : "page"), outcome: detail.outcome || "attempt" };
    if (typeof CustomEvent === "function" && typeof document.dispatchEvent === "function") {
      document.dispatchEvent(new CustomEvent("fashionpur:identity", { detail: { event, ...safeDetail } }));
    }
    // Deliberately excludes phone numbers, cart tokens, OTPs, and product URLs.
    console.info("[Fashionpur Identity]", event, safeDetail);
  };

  const resolveLogoUrl = () => {
    const themeLogo = document.querySelector?.(".header__heading-logo, header img[alt*='Fashionpur' i], header img[src*='fashionpur-logo' i]");
    const raw = themeLogo?.currentSrc || themeLogo?.getAttribute?.("src") || host.dataset.logoUrl || FALLBACK_LOGO_URL;
    if (!raw) return "";
    return raw.startsWith("//") ? `https:${raw}` : raw;
  };

  const secretFor = (token) => {
    if (cartClaimSecrets.has(token)) return cartClaimSecrets.get(token);
    const key = `fashionpur_cart_claim_${token}`;
    let value;
    try { value = localStorage.getItem(key); } catch { /* Keep a page-local key when browser storage is blocked. */ }
    if (!value) {
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      value = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
      try { localStorage.setItem(key, value); } catch { /* The page-local key remains valid for this sign-in. */ }
    }
    cartClaimSecrets.set(token, value);
    return value;
  };

  const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
  const attemptId = () => crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  const syncCartPayload = async (snapshot, { keepalive = false } = {}) => {
    if (!endpoint || !snapshot?.token) return;
    const signature = popupState.cartSignature(snapshot);
    if (signature && signature === lastSyncedSignature) return;
    const post = () => fetch(endpoint, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "content-type": "application/json",
        "x-fashionpur-cart-claim": secretFor(snapshot.token),
        "x-fashionpur-attempt": attemptId(),
      },
      // The server rejects an older snapshot that arrives after a newer one.
      body: JSON.stringify({ ...snapshot, capturedAt: Date.now() }),
      keepalive,
    });
    let res = await post().catch(() => null);
    if ((!res || (!res.ok && res.status >= 500)) && !keepalive) {
      await pause(800);
      res = await post().catch(() => null);
    }
    if (res?.ok && signature) {
      lastSyncedSignature = signature;
      claimCurrentCartIfAuthenticated(snapshot);
    }
  };

  const readCart = async ({ keepalive = false } = {}) => {
    if (cartReadInFlight && !keepalive) return cartReadInFlight;
    const run = (async () => {
      try {
        const response = await fetch("/cart.js", { credentials: "same-origin", cache: "no-store", keepalive });
        if (!response.ok) return null;
        cart = await response.json();
        if (cartItemCount(cart) <= 0) cancelScheduledCartPopup();
        return cart;
      } catch {
        return null;
      }
    })();
    if (!keepalive) {
      cartReadInFlight = run;
      run.finally(() => { if (cartReadInFlight === run) cartReadInFlight = null; });
    }
    return run;
  };

  const capture = async ({ force = false, keepalive = false } = {}) => {
    if (!endpoint) return null;
    if (syncInFlight && !force && !keepalive) return syncInFlight;
    const run = (async () => {
      const latest = await readCart({ keepalive });
      if (latest?.token) {
        if (force) lastSyncedSignature = "";
        await syncCartPayload(latest, { keepalive });
      }
      return latest;
    })();
    if (!keepalive) {
      syncInFlight = run;
      run.finally(() => { if (syncInFlight === run) syncInFlight = null; });
    }
    return run;
  };

  const scheduleCartCapture = (waitMs = 250, options = {}) => {
    clearTimeout(captureDebounceTimer);
    captureDebounceTimer = setTimeout(() => { capture(options); }, waitMs);
  };

  const go = (path = "/account/profile") => {
    if (!accountUrl) return;
    const url = new URL(accountUrl, location.origin);
    url.pathname = path;
    url.searchParams.set("return_to", host.dataset.returnTo || location.pathname);
    location.assign(url.toString());
  };

  const COUNTRY_OPTIONS = `<option data-code="IN" value="🇮🇳 India +91">🇮🇳 India (+91)</option><option data-code="US" value="🇺🇸 United States +1">🇺🇸 United States (+1)</option><option data-code="CA" value="🇨🇦 Canada +1">🇨🇦 Canada (+1)</option><option data-code="GB" value="🇬🇧 United Kingdom +44">🇬🇧 United Kingdom (+44)</option><option data-code="AE" value="🇦🇪 United Arab Emirates +971">🇦🇪 UAE (+971)</option><option data-code="SA" value="🇸🇦 Saudi Arabia +966">🇸🇦 Saudi Arabia (+966)</option><option data-code="QA" value="🇶🇦 Qatar +974">🇶🇦 Qatar (+974)</option><option data-code="KW" value="🇰🇼 Kuwait +965">🇰🇼 Kuwait (+965)</option><option data-code="BH" value="🇧🇭 Bahrain +973">🇧🇭 Bahrain (+973)</option><option data-code="OM" value="🇴🇲 Oman +968">🇴🇲 Oman (+968)</option><option data-code="DE" value="🇩🇪 Germany +49">🇩🇪 Germany (+49)</option><option data-code="FR" value="🇫🇷 France +33">🇫🇷 France (+33)</option><option data-code="IT" value="🇮🇹 Italy +39">🇮🇹 Italy (+39)</option><option data-code="ES" value="🇪🇸 Spain +34">🇪🇸 Spain (+34)</option><option data-code="NL" value="🇳🇱 Netherlands +31">🇳🇱 Netherlands (+31)</option><option data-code="BE" value="🇧🇪 Belgium +32">🇧🇪 Belgium (+32)</option><option data-code="IE" value="🇮🇪 Ireland +353">🇮🇪 Ireland (+353)</option><option data-code="SE" value="🇸🇪 Sweden +46">🇸🇪 Sweden (+46)</option><option data-code="CH" value="🇨🇭 Switzerland +41">🇨🇭 Switzerland (+41)</option>`;

  const modal = document.createElement("section");
  modal.className = "fashionpur-otp";
  modal.dataset.uiVariant = uiVariant;
  modal.hidden = true;
  const defaultCopy = popupState.popupCopyForContext("login", { variant: uiVariant });
  modal.innerHTML = `<div class="fashionpur-otp__panel" role="dialog" aria-modal="true" aria-labelledby="fashionpur-otp-title"><div class="fashionpur-otp__banner"><div class="fashionpur-otp__logo-wrap"><img class="fashionpur-otp__logo" alt="Fashionpur"><span class="fashionpur-otp__logo-fallback" hidden>Fashionpur</span></div><button class="fashionpur-otp__close" type="button" aria-label="Close">×</button></div><div class="fashionpur-otp__body"><p class="fashionpur-otp__brand">FASHIONPUR</p><section data-step="number"><h2 id="fashionpur-otp-title">${defaultCopy.heading}</h2><p class="fashionpur-otp__intro">${defaultCopy.description}</p><div class="fashionpur-otp__cart-strip" data-cart-strip hidden></div><label class="fashionpur-otp__label fashionpur-otp__classic-label" for="fashionpur-otp-phone">Mobile number</label><div class="fashionpur-otp__field"><span class="fashionpur-otp__field-caption" aria-hidden="true">Enter mobile no.</span><div class="fashionpur-otp__phone-row"><div class="fashionpur-otp__country-wrap"><span class="fashionpur-otp__country-prefix" data-country-prefix aria-hidden="true">+91 ▾</span><select id="fashionpur-otp-countries" class="fashionpur-otp__country" aria-label="Country or dialing code">${COUNTRY_OPTIONS}</select></div><input id="fashionpur-otp-phone" class="fashionpur-otp__phone" type="tel" placeholder="${isNykaaUi ? "XXX-XXX-XXXX" : "Enter mobile number"}" inputmode="tel" autocomplete="tel-national"></div></div><div id="fashionpur-msg91-captcha" class="fashionpur-otp__captcha"></div><p class="fashionpur-otp__whatsapp-notice">By continuing, you agree to receive Fashionpur cart reminders and offers on WhatsApp. You can opt out anytime.</p><p class="fashionpur-otp__terms">By continuing, you agree to Fashionpur's <a href="/policies/terms-of-service">Terms &amp; Conditions</a> and <a href="/policies/privacy-policy">Privacy Policy</a>.</p></section><section data-step="code" hidden><h2>Verify your number</h2><p class="fashionpur-otp__intro">Enter the ${otpLength}-digit code sent to</p><div class="fashionpur-otp__dest-row"><p class="fashionpur-otp__destination" data-otp-destination></p><button class="fashionpur-otp__change" type="button">Change</button></div><label class="fashionpur-otp__label" for="fashionpur-otp-code">Verification code</label><div class="fashionpur-otp__digits" data-otp-digits></div><input id="fashionpur-otp-code" class="fashionpur-otp__code" type="text" placeholder="${"– ".repeat(otpLength).trim()}" maxlength="${otpLength}" inputmode="numeric" autocomplete="one-time-code"></section><p class="fashionpur-otp__error" role="alert"></p><button class="fashionpur-otp__continue" type="button">${defaultCopy.submitLabel}</button><button class="fashionpur-otp__dismiss fashionpur-otp__not-now" type="button">Not now</button><p class="fashionpur-otp__secure">Secure OTP login</p></div></div>`;
  document.body.append(modal);

  const button = modal.querySelector(".fashionpur-otp__continue");
  const titleHeading = modal.querySelector("#fashionpur-otp-title");
  const introCopy = modal.querySelector('[data-step="number"] .fashionpur-otp__intro');
  const phoneInput = modal.querySelector(".fashionpur-otp__phone");
  const countryInput = modal.querySelector(".fashionpur-otp__country");
  const countryPrefix = modal.querySelector("[data-country-prefix]");
  const codeInput = modal.querySelector(".fashionpur-otp__code");
  const digitsWrap = modal.querySelector("[data-otp-digits]");
  const cartStrip = modal.querySelector("[data-cart-strip]");
  const error = modal.querySelector(".fashionpur-otp__error");
  const numberStep = modal.querySelector('[data-step="number"]');
  const codeStep = modal.querySelector('[data-step="code"]');
  const destination = modal.querySelector("[data-otp-destination]");
  const changeNumber = modal.querySelector(".fashionpur-otp__change");
  const notNowBtn = modal.querySelector(".fashionpur-otp__not-now") || modal.querySelector(".fashionpur-otp__dismiss");
  const termsCopy = modal.querySelector(".fashionpur-otp__terms");
  const bannerLogo = modal.querySelector(".fashionpur-otp__logo");
  const bannerLogoFallback = modal.querySelector(".fashionpur-otp__logo-fallback");
  const countries = [...modal.querySelectorAll("#fashionpur-otp-countries option")];
  const countryOption = (value) => countries.find((option) => option.dataset.code === value || option.value === value);
  const suggested = countryOption(host.dataset.country) || countryOption("IN");
  if (suggested) countryInput.value = suggested.value;

  if (bannerLogo) {
    const logoSrc = resolveLogoUrl();
    if (logoSrc) bannerLogo.src = logoSrc;
    else { bannerLogo.hidden = true; if (bannerLogoFallback) bannerLogoFallback.hidden = false; }
    bannerLogo.addEventListener?.("error", () => {
      bannerLogo.hidden = true;
      if (bannerLogoFallback) bannerLogoFallback.hidden = false;
    });
  }

  // Reorder Terms footer beneath CTA in Nykaa layout while keeping numberStep fallback in FakeElement tests
  if (isNykaaUi && termsCopy && notNowBtn) {
    notNowBtn.after?.(termsCopy);
  }

  // Build individual OTP digit boxes when supported in the real DOM
  const digitInputs = [];
  if (digitsWrap && isNykaaUi) {
    codeInput.className = "fashionpur-otp__code fashionpur-otp__code--sr";
    codeInput.setAttribute("tabindex", "-1");
    codeInput.setAttribute("aria-hidden", "true");
    for (let i = 0; i < otpLength; i += 1) {
      const box = document.createElement("input");
      box.type = "text";
      box.inputMode = "numeric";
      box.maxLength = i === 0 ? otpLength : 1;
      box.className = "fashionpur-otp__digit";
      box.setAttribute("aria-label", `Digit ${i + 1} of ${otpLength}`);
      if (i === 0) box.autocomplete = "one-time-code";
      digitInputs.push(box);
      digitsWrap.append(box);
    }
  } else if (digitsWrap) {
    digitsWrap.hidden = true;
  }

  const syncDigitsToCode = () => {
    if (!digitInputs.length) return;
    codeInput.value = digitInputs.map((box) => box.value).join("").slice(0, otpLength);
  };
  const syncCodeToDigits = (raw = codeInput.value) => {
    const clean = String(raw || "").replace(/\D/g, "").slice(0, otpLength);
    codeInput.value = clean;
    digitInputs.forEach((box, idx) => { box.value = clean[idx] || ""; });
  };
  const clearOtpErrorHighlight = () => { digitsWrap?.classList?.remove?.("fashionpur-otp__digits--error"); };
  const setOtpErrorHighlight = () => { if (digitInputs.length) digitsWrap?.classList?.add?.("fashionpur-otp__digits--error"); };

  const currentOtpValue = () => {
    if (digitInputs.length) syncDigitsToCode();
    return String(codeInput.value || "").trim();
  };

  const selectedDialingPrefix = () => {
    const selected = countryOption(countryInput.value);
    const digitsMatch = (selected?.value || countryInput.value || "").match(/\+(\d+)/)?.[1];
    return `+${digitsMatch || "91"}`;
  };

  const updateCountryPrefixBadge = () => {
    if (countryPrefix) countryPrefix.textContent = `${selectedDialingPrefix()} ▾`;
  };
  updateCountryPrefixBadge();

  const renderCartPreview = () => {
    if (!cartStrip) return;
    if ((popupContext === "cart" && !isNykaaUi) || (popupContext !== "cart" && popupContext !== "removal")) {
      cartStrip.hidden = true;
      cartStrip.replaceChildren();
      return;
    }
    const preview = popupState.formatCartItemsPreview(cart, 4);
    if (!preview.items.length) {
      cartStrip.hidden = true;
      cartStrip.replaceChildren();
      return;
    }
    cartStrip.hidden = false;
    cartStrip.replaceChildren();

    const row = document.createElement("div");
    row.className = "fashionpur-otp__cart-thumbs";
    for (const item of preview.items) {
      const thumbCard = document.createElement("div");
      thumbCard.className = "fashionpur-otp__cart-item";
      thumbCard.title = item.title;
      if (item.imageUrl) {
        const img = document.createElement("img");
        img.src = item.imageUrl;
        img.alt = item.title;
        img.loading = "eager";
        thumbCard.append(img);
      } else {
        const placeholder = document.createElement("span");
        placeholder.className = "fashionpur-otp__cart-placeholder";
        placeholder.textContent = item.title.slice(0, 1).toUpperCase();
        thumbCard.append(placeholder);
      }
      if (item.quantity > 1) {
        const qty = document.createElement("span");
        qty.className = "fashionpur-otp__cart-qty";
        qty.textContent = `×${item.quantity}`;
        thumbCard.append(qty);
      }
      row.append(thumbCard);
    }
    if (preview.overflowCount > 0) {
      const more = document.createElement("div");
      more.className = "fashionpur-otp__cart-more";
      more.textContent = `+${preview.overflowCount}`;
      row.append(more);
    }

    const meta = document.createElement("p");
    meta.className = "fashionpur-otp__cart-meta";
    const countLabel = `${preview.itemCount} ${preview.itemCount === 1 ? "item" : "items"} in your bag`;
    meta.textContent = preview.formattedTotal ? `${countLabel} • ${preview.formattedTotal}` : countLabel;

    cartStrip.append(row, meta);
  };

  const activeCopy = () => popupState.popupCopyForContext(popupContext === "removal" && !storefrontAuthenticated ? "cart" : popupContext, {
    cartHeading,
    cartDescription,
    variant: uiVariant,
  });

  const syncPrimaryButtonState = () => {
    if (otpState === "sending" || otpState === "resending" || otpState === "verifying" || otpState === "redirecting") {
      button.disabled = true;
      return;
    }
    if ((popupContext === "removal" || popupContext === "saved") && storefrontAuthenticated) {
      button.disabled = false;
      return;
    }
    if (!numberStep.hidden) {
      if (isNykaaUi) {
        button.disabled = !popupState.isValidMobileForDialingCode(phoneInput.value, selectedDialingPrefix());
      } else {
        button.disabled = false;
      }
    } else if (isNykaaUi) {
      button.disabled = !popupState.isOtpCode(currentOtpValue(), otpLength);
    } else {
      button.disabled = false;
    }
  };

  const applyContextCopy = () => {
    const copy = activeCopy();
    titleHeading.textContent = copy.heading;
    introCopy.textContent = copy.description;
    if (notNowBtn) {
      notNowBtn.hidden = popupContext === "saved" ? false : (isNykaaUi ? popupContext !== "cart" : popupContext === "login");
      notNowBtn.textContent = popupContext === "saved" ? "Leave bag saved" : "Not now";
    }
    renderCartPreview();
    if (!numberStep.hidden) button.textContent = copy.submitLabel;
    syncPrimaryButtonState();
  };

  const dialingCode = () => {
    const selected = countryOption(countryInput.value)?.value.match(/\+(\d+)/)?.[1];
    if (!phone?.startsWith("+")) return `+${selected || "91"}`;
    const knownCodes = countries.map((option) => option.value.match(/\+(\d+)/)?.[1]).filter(Boolean).sort((left, right) => right.length - left.length);
    return `+${knownCodes.find((code) => phone.startsWith(`+${code}`)) || selected || "91"}`;
  };
  const setStep = (step) => {
    numberStep.hidden = step !== "number";
    codeStep.hidden = step !== "code";
    button.textContent = step === "code" ? (isNykaaUi ? "Verify OTP" : "Verify & continue") : activeCopy().submitLabel;
    if (step === "number") phoneInput.focus();
    else if (step === "code") (digitInputs[0] || codeInput).focus();
    syncPrimaryButtonState();
  };
  const showError = (item) => { error.textContent = popupState.shopperError(item?.message || item); };

  const cancelScheduledCartPopup = () => {
    clearTimeout(scheduledCartTimer);
    scheduledCartTimer = null;
  };

  const persistDismissal = () => {
    const until = String(Date.now() + dismissDurationMs);
    try { localStorage.setItem(DISMISS, until); } catch { /* Private browsing may block storage. */ }
    broadcast?.postMessage({ type: "dismissed", until });
  };

  const replayAbandonedAction = (action) => {
    if (!action) return;
    if (action.type === "remove" && action.element?.isConnected !== false) {
      const target = action.element.matches?.("cart-remove-button")
        ? (action.element.querySelector?.("a, button") || action.element)
        : action.element;
      bypassClickForElement = target;
      setTimeout(() => {
        try { target.click?.(); } finally {
          setTimeout(() => { if (bypassClickForElement === target) bypassClickForElement = null; }, 50);
        }
      }, 0);
    } else if (action.type === "navigate" && action.href) {
      location.assign(action.href);
    }
  };

  const dismiss = async () => {
    clearInterval(resendTimer);
    cancelScheduledCartPopup();
    pendingAutoTrigger = null;
    const pending = pendingAbandonedAction;
    pendingAbandonedAction = null;
    modal.hidden = true;
    modal.classList?.remove?.("is-loading");
    if (popupContext === "cart") persistDismissal();
    recordEvent("popup.dismissed", { context: popupContext, outcome: pending?.type || "closed" });
    opener?.focus?.();
    // Take the last snapshot before replaying removal. A short timeout keeps a
    // proxy outage from trapping the shopper.
    if (pending?.type === "remove") await Promise.race([capture({ force: true }), pause(1200)]).catch(() => null);
    replayAbandonedAction(pending);
  };
  const keepInBag = () => {
    const wasRemoval = popupContext === "removal";
    pendingAbandonedAction = null;
    modal.hidden = true;
    modal.classList?.remove?.("is-loading");
    opener?.focus?.();
    if (wasRemoval) recordEvent("removal.cancelled", { context: "removal", outcome: "kept" });
  };
  modal.querySelector(".fashionpur-otp__close").addEventListener("click", dismiss);
  notNowBtn?.addEventListener("click", dismiss);

  const resetPopup = ({ keepPhone = false } = {}) => {
    const reset = popupState.resetVerification();
    clearInterval(resendTimer);
    requestId = reset.requestId;
    phone = reset.phone;
    resendUntil = reset.resendUntil;
    resendCount = 0;
    otpState = "idle";
    if (!keepPhone) phoneInput.value = "";
    syncCodeToDigits("");
    clearOtpErrorHighlight();
    resend.hidden = true;
    resend.disabled = false;
    resend.textContent = "Resend OTP";
    error.textContent = reset.error || "";
    modal.classList?.remove?.("is-loading");
    applyContextCopy();
    setStep(reset.stage);
    if (widgetConfig && (captchaDirty || widgetInitializationError)) {
      reinitWidget().catch(() => {});
    }
  };
  const showPopup = (trigger = document.activeElement, context = "login") => {
    if (!modal.hidden) return;
    popupContext = context === "cart" || context === "removal" || context === "saved" ? context : "login";
    cancelScheduledCartPopup();
    opener = trigger instanceof HTMLElement ? trigger : null;
    resetPopup();
    modal.hidden = false;
    // A known customer must never be asked for their phone again on a removal.
    if (popupContext === "saved" || (popupContext === "removal" && storefrontAuthenticated)) setStep("saved");
    recordEvent("popup.displayed", { context: popupContext });
    if ((popupContext === "cart" || popupContext === "saved") && !cart) {
      readCart().then(() => { if (!modal.hidden && (popupContext === "cart" || popupContext === "saved")) renderCartPreview(); });
    }
    if (popupContext === "saved" || (popupContext === "removal" && storefrontAuthenticated)) {
      button.focus();
    } else {
      phoneInput.focus();
      loadWidget().catch(() => {});
    }
  };
  changeNumber.addEventListener("click", () => { resetPopup({ keepPhone: true }); phoneInput.focus(); });

  phoneInput.addEventListener("input", () => {
    error.textContent = "";
    syncPrimaryButtonState();
  });
  countryInput.addEventListener("change", () => {
    updateCountryPrefixBadge();
    error.textContent = "";
    syncPrimaryButtonState();
  });

  codeInput.addEventListener("input", () => {
    syncCodeToDigits(codeInput.value);
    clearOtpErrorHighlight();
    error.textContent = "";
    syncPrimaryButtonState();
  });

  digitInputs.forEach((box, idx) => {
    box.addEventListener("input", () => {
      const cleaned = box.value.replace(/\D/g, "");
      error.textContent = "";
      clearOtpErrorHighlight();
      if (cleaned.length > 1) {
        for (let offset = 0; offset < cleaned.length && idx + offset < digitInputs.length; offset += 1) {
          digitInputs[idx + offset].value = cleaned[offset];
        }
        syncDigitsToCode();
        const nextIdx = Math.min(digitInputs.length - 1, idx + cleaned.length);
        digitInputs[nextIdx].focus();
        syncPrimaryButtonState();
        return;
      }
      box.value = cleaned.slice(0, 1);
      syncDigitsToCode();
      if (box.value && idx < digitInputs.length - 1) digitInputs[idx + 1].focus();
      syncPrimaryButtonState();
    });

    box.addEventListener("paste", (event) => {
      const text = event.clipboardData?.getData("text") || "";
      const pasted = text.replace(/\D/g, "").slice(0, otpLength);
      if (!pasted) return;
      event.preventDefault();
      error.textContent = "";
      clearOtpErrorHighlight();
      const start = pasted.length >= otpLength ? 0 : idx;
      for (let offset = 0; offset < pasted.length && start + offset < digitInputs.length; offset += 1) {
        digitInputs[start + offset].value = pasted[offset];
      }
      syncDigitsToCode();
      const focusIdx = Math.min(digitInputs.length - 1, start + pasted.length - 1);
      digitInputs[focusIdx].focus();
      syncPrimaryButtonState();
    });

    box.addEventListener("keydown", (event) => {
      if (event.key === "Backspace") {
        if (box.value) {
          box.value = "";
          syncDigitsToCode();
          syncPrimaryButtonState();
          event.preventDefault();
        } else if (idx > 0) {
          digitInputs[idx - 1].value = "";
          digitInputs[idx - 1].focus();
          syncDigitsToCode();
          syncPrimaryButtonState();
          event.preventDefault();
        }
      } else if (event.key === "ArrowLeft" && idx > 0) {
        event.preventDefault();
        digitInputs[idx - 1].focus();
      } else if (event.key === "ArrowRight" && idx < digitInputs.length - 1) {
        event.preventDefault();
        digitInputs[idx + 1].focus();
      } else if (event.key === "Enter" && popupState.isOtpCode(currentOtpValue(), otpLength)) {
        event.preventDefault();
        button.click();
      }
    });

    box.addEventListener("focus", () => box.select?.());
  });

  phoneInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !button.disabled) {
      event.preventDefault();
      button.click();
    }
  });

  document.addEventListener("keydown", (event) => {
    if (modal.hidden || !(event instanceof KeyboardEvent)) return;
    if (event.key === "Escape") { event.preventDefault(); dismiss(); return; }
    if (event.key !== "Tab") return;
    const focusable = [...modal.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), a[href]')].filter((item) => !item.hidden && !item.closest('[hidden]') && !item.classList?.contains?.("fashionpur-otp__code--sr"));
    const first = focusable[0];
    const last = focusable.at(-1);
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  });

  const json = async (response) => {
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Please try again.");
    return data;
  };
  const api = (path, body) => fetch(new URL(path, accountUrl).toString(), {
    method: "POST", credentials: "include", headers: { "content-type": "application/json", "x-fashionpur-attempt": attemptId() }, body: JSON.stringify(body),
  }).then(json);
  const getWidgetConfig = () => fetch(new URL("/account/api/otp/widget-config", accountUrl).toString(), { credentials: "include" }).then(json);
  // MSG91's browser SDK returns provider errors under `data.errors` (often arrays)
  // or `errors` arrays. Preserve its safe, shopper-facing message instead of
  // replacing it with an unhelpful generic error.
  const callbackError = (reason) => new Error(popupState.extractProviderError(reason));
  const asPromise = (call) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("verification service timed out")), 20000);
    const finish = (callback) => (value) => { clearTimeout(timer); callback(value); };
    try { call(finish(resolve), finish(reject)); } catch (error) { clearTimeout(timer); reject(error); }
  });
  const widgetData = () => typeof window.getWidgetData === "function" ? window.getWidgetData() : null;
  const captchaTypeOf = (data) => Number(data?.widgetMeta?.captcha_type ?? data?.widgetMeta?.captchaType ?? 0);
  const needsInteractiveCaptcha = (data) => Boolean(data?.captchaValidations) && (captchaTypeOf(data) === 1 || captchaTypeOf(data) === 3);
  const captchaIframeRendered = () => Boolean(document.getElementById(CAPTCHA_CONTAINER_ID)?.querySelector("iframe"));
  const waitForWidgetReady = async () => {
    let data = null;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      if (widgetInitializationError) throw new Error(widgetInitializationError);
      data = widgetData();
      if (data) break;
      await pause(100);
    }
    if (!data) throw new Error("MSG91 Widget is still initializing. Please try again.");
    if (needsInteractiveCaptcha(data)) {
      for (let attempt = 0; attempt < 80; attempt += 1) {
        if (widgetInitializationError) throw new Error(widgetInitializationError);
        if (captchaIframeRendered() && typeof window.isCaptchaVerified === "function") return data;
        await pause(100);
      }
      throw new Error("Security check network load timed out. Please try again.");
    }
    return data;
  };
  const extractAccessToken = (value) => {
    const root = value && typeof value === "object" ? value : {};
    const nested = root.data && typeof root.data === "object" ? root.data : {};
    const candidates = [
      typeof value === "string" ? value : null,
      root["access-token"], root.accessToken, root.access_token, root.token,
      nested["access-token"], nested.accessToken, nested.access_token, nested.token,
      root.message, nested.message,
    ];
    return candidates.find((candidate) => typeof candidate === "string" && /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(candidate)) || null;
  };
  const retryChannel = () => String(widgetData()?.widgetType?.value ?? widgetData()?.widgetType) === "2" ? "11" : null;
  const initWidgetInstance = async (config) => {
    if (!window.initSendOTP) throw new Error("MSG91 Widget did not initialize.");
    widgetInitializationError = null;
    captchaDirty = false;
    document.getElementById(CAPTCHA_CONTAINER_ID)?.replaceChildren();
    window.initSendOTP({
      widgetId: config.widgetId,
      tokenAuth: config.tokenAuth,
      exposeMethods: true,
      captchaRenderId: CAPTCHA_CONTAINER_ID,
      success: () => {},
      failure: (item) => { widgetInitializationError = callbackError(item).message; },
    });
    if (!window.sendOtp || !window.verifyOtp || !window.retryOtp) throw new Error("MSG91 Widget is not ready. Please try again.");
    return waitForWidgetReady();
  };
  const loadWidget = async () => {
    if (!widgetInitializationError && window.sendOtp && window.verifyOtp && window.retryOtp && widgetConfig && widgetData() && (!needsInteractiveCaptcha(widgetData()) || captchaIframeRendered())) {
      return widgetData();
    }
    if (widgetLoading) return widgetLoading;
    widgetLoading = (async () => {
      if (!widgetConfig) widgetConfig = await getWidgetConfig();
      if (!window.initSendOTP) {
        await new Promise((resolve, reject) => {
          const script = document.createElement("script");
          script.src = "https://verify.msg91.com/otp-provider.js";
          script.async = true;
          script.onload = resolve;
          script.onerror = () => reject(new Error("MSG91 could not load. Check your connection and try again."));
          document.head.append(script);
        });
      }
      return initWidgetInstance(widgetConfig);
    })();
    try { return await widgetLoading; } finally { widgetLoading = null; }
  };
  const reinitWidget = async () => {
    if (!widgetConfig || !window.initSendOTP) return loadWidget();
    if (widgetLoading) await widgetLoading.catch(() => null);
    widgetLoading = initWidgetInstance(widgetConfig);
    try { return await widgetLoading; } finally { widgetLoading = null; }
  };
  const completeWidgetVerify = async (accessToken) => {
    const copy = activeCopy();
    const effectiveReturnPath = copy.returnPathOverride || `${location.pathname}${location.search}`;
    const result = await api("/account/api/otp/widget-verify", {
      accessToken,
      expectedPhone: phone || null,
      // The notice shown in this same popup is the affirmative login action.
      // The backend records its own canonical text and version after MSG91
      // verifies the OTP; this client flag is only the acknowledgement signal.
      consent: true,
      consentSource: copy.consentSource,
      locale: navigator.language || null,
      cartToken: cart?.token,
      cartClaimSecret: cart?.token ? secretFor(cart.token) : null,
      returnPath: effectiveReturnPath,
    });
    if (!result.handoffUrl) throw new Error("Fashionpur could not complete your secure sign-in. Please try again.");
    pendingAbandonedAction = null;
    storefrontAuthenticated = true;
    authStatus = "authenticated";
    sessionChecked = true;
    broadcast?.postMessage({ type: "authenticated" });
    return result;
  };
  const sendWidgetOtp = async () => {
    const readyData = await loadWidget();
    if (widgetInitializationError) throw new Error(widgetInitializationError);
    if (needsInteractiveCaptcha(readyData) && !window.isCaptchaVerified?.()) {
      throw new Error("Please complete the security check above before continuing.");
    }
    captchaDirty = true;
    try {
      const data = await asPromise((resolve, reject) => window.sendOtp(phone.slice(1), resolve, (item) => reject(callbackError(item))));
      const invisibleAccessToken = data?.invisibleVerified ? extractAccessToken(data) : null;
      if (invisibleAccessToken) return { invisibleAccessToken };
      requestId = data?.message || data?.data?.request_id || data?.requestId || data?.reqId || null;
      if (!requestId) throw new Error("MSG91 did not return an OTP request. Please try again.");
      return { invisibleAccessToken: null };
    } catch (item) {
      if (/timed out|captcha/i.test(item?.message || "") && window.isCaptchaVerified?.()) {
        reinitWidget().catch(() => {});
      }
      throw item;
    }
  };
  const retryWidgetOtp = async () => {
    await loadWidget();
    const data = await asPromise((resolve, reject) => window.retryOtp(retryChannel(), resolve, (item) => reject(callbackError(item)), requestId));
    if (data?.type === "error") throw callbackError(data);
    requestId = data?.message || data?.requestId || data?.reqId || requestId;
  };
  const verifyWidgetOtp = async () => {
    const data = await asPromise((resolve, reject) => window.verifyOtp(currentOtpValue(), resolve, (item) => reject(callbackError(item)), requestId));
    const accessToken = extractAccessToken(data);
    if (!accessToken) throw new Error("MSG91 did not return a verified login token. Please request a new code.");
    return completeWidgetVerify(accessToken);
  };

  const resend = document.createElement("button");
  resend.type = "button";
  resend.hidden = true;
  resend.className = "fashionpur-otp__dismiss fashionpur-otp__resend";
  const resendAnchor = digitsWrap || codeInput;
  resendAnchor.after(resend);
  const policyLinks = host.querySelector(".fashionpur-identity__policies");
  const terms = policyLinks?.querySelector("[data-identity-terms]");
  const privacy = policyLinks?.querySelector("[data-identity-privacy]");
  if (termsCopy && (terms || privacy)) {
    termsCopy.replaceChildren(isNykaaUi ? "By continuing, I agree to Fashionpur's " : "By continuing, you agree to our ");
    if (terms) {
      const clonedTerms = terms.cloneNode(true);
      if (isNykaaUi) clonedTerms.textContent = "Terms & Conditions";
      termsCopy.append(clonedTerms);
    } else {
      termsCopy.append(isNykaaUi ? "Terms & Conditions" : "Terms");
    }
    termsCopy.append(" and ");
    if (privacy) termsCopy.append(privacy.cloneNode(true)); else termsCopy.append("Privacy Policy");
    termsCopy.append(".");
  }
  const maxResends = () => {
    const raw = Number(widgetData()?.retryCount);
    return Number.isFinite(raw) && raw > 0 ? Math.min(raw, 5) : 3;
  };
  const countdown = () => {
    clearInterval(resendTimer);
    resend.hidden = false;
    const renderTick = () => {
      if (resendCount >= maxResends()) {
        clearInterval(resendTimer);
        resend.disabled = true;
        resend.textContent = "Resend limit reached";
        return;
      }
      const seconds = Math.ceil((resendUntil - Date.now()) / 1000);
      if (seconds <= 0) {
        clearInterval(resendTimer);
        resend.disabled = false;
        resend.textContent = "Resend OTP";
      } else {
        resend.disabled = true;
        resend.textContent = isNykaaUi ? `Resend OTP in ${seconds}s` : `Resend available in ${seconds}s`;
      }
    };
    renderTick();
    if (resendCount < maxResends()) {
      resendTimer = setInterval(renderTick, 250);
    }
  };
  resend.addEventListener("click", async () => {
    if (otpState !== "awaiting-code") return;
    if (resendCount >= maxResends()) {
      resend.disabled = true;
      resend.textContent = "Resend limit reached";
      error.textContent = "Maximum resend limit reached. Use Change number to request a new OTP.";
      return;
    }
    otpState = "resending";
    error.textContent = "";
    clearOtpErrorHighlight();
    resend.disabled = true;
    resend.textContent = "Resending…";
    try {
      await retryWidgetOtp();
      resendCount += 1;
      resendUntil = Date.now() + 30000;
      countdown();
    } catch (item) {
      if (resendCount >= maxResends()) {
        resend.disabled = true;
        resend.textContent = "Resend limit reached";
      } else {
        resend.disabled = false;
        resend.textContent = "Resend OTP";
      }
      showError(item);
    } finally {
      if (otpState === "resending") otpState = "awaiting-code";
    }
  });

  button.addEventListener("click", async () => {
    error.textContent = "";
    clearOtpErrorHighlight();
    if (popupContext === "saved" && storefrontAuthenticated) {
      pendingAbandonedAction = null;
      modal.hidden = true;
      opener?.focus?.();
      recordEvent("saved_bag.continued", { context: "saved", outcome: "stayed" });
      return;
    }
    if (popupContext === "removal" && storefrontAuthenticated) {
      keepInBag();
      return;
    }
    if (otpState === "sending" || otpState === "resending" || otpState === "verifying" || otpState === "redirecting") return;
    if (!requestId) {
      const raw = phoneInput.value.trim();
      const selected = countryOption(countryInput.value);
      if (!selected && !raw.startsWith("+")) {
        error.textContent = "Choose a country from the list, or enter the complete number with + country code.";
        return;
      }
      const selectedDialingCode = selected?.value.match(/\+(\d+)/)?.[1] || "91";
      const cleanDigits = raw.replace(/\D/g, "");
      if (raw.startsWith("+")) {
        phone = `+${cleanDigits}`;
      } else {
        phone = `+${selectedDialingCode}${cleanDigits}`;
      }
      if (isNykaaUi && !popupState.isValidMobileForDialingCode(raw, `+${selectedDialingCode}`)) {
        error.textContent = selectedDialingCode === "91"
          ? "Enter a valid 10-digit Indian mobile number."
          : "Enter a valid mobile number.";
        syncPrimaryButtonState();
        return;
      }
      if (!/^\+\d{7,15}$/.test(phone)) {
        error.textContent = "Enter a valid international mobile number.";
        return;
      }
      otpState = "sending";
      modal.classList?.add?.("is-loading");
      button.disabled = true;
      button.textContent = "Sending OTP…";
      try {
        const sendResult = await sendWidgetOtp();
        if (sendResult.invisibleAccessToken) {
          const result = await completeWidgetVerify(sendResult.invisibleAccessToken);
          otpState = "redirecting";
          clearInterval(resendTimer);
          location.assign(result.handoffUrl);
          return;
        }
        otpState = "awaiting-code";
        destination.textContent = popupState.maskPhone(phone, dialingCode());
        syncCodeToDigits("");
        setStep("code");
        resendUntil = Date.now() + 30000;
        countdown();
        (digitInputs[0] || codeInput).focus();
      } catch (item) {
        showError(item);
        button.textContent = activeCopy().submitLabel;
      } finally {
        if (otpState === "sending") otpState = "idle";
        modal.classList?.remove?.("is-loading");
        syncPrimaryButtonState();
      }
      return;
    }
    const code = currentOtpValue();
    if (!popupState.isOtpCode(code, otpLength)) {
      setOtpErrorHighlight();
      error.textContent = `Enter the ${otpLength}-digit code sent to your phone.`;
      syncPrimaryButtonState();
      return;
    }
    otpState = "verifying";
    modal.classList?.add?.("is-loading");
    button.disabled = true;
    button.textContent = "Verifying…";
    try {
      const result = await verifyWidgetOtp();
      otpState = "redirecting";
      clearInterval(resendTimer);
      location.assign(result.handoffUrl);
    } catch (item) {
      setOtpErrorHighlight();
      showError(item);
    } finally {
      if (otpState === "verifying") otpState = "awaiting-code";
      modal.classList?.remove?.("is-loading");
      if (otpState !== "redirecting") {
        button.textContent = isNykaaUi ? "Verify OTP" : "Verify & continue";
        syncPrimaryButtonState();
      }
    }
  });

  const isBusyInteracting = () => {
    const active = document.activeElement;
    if (active && !modal.contains(active) && active.matches("input, textarea, select")) return true;
    if (document.querySelector("header [aria-expanded='true'], nav [aria-expanded='true'], header details[open], .header__submenu:hover")) return true;
    return false;
  };

  const isPopupEligibleBase = ({ allowDrawer = false, checkAutoTriggered = true } = {}) => popupState.shouldTriggerCartPopup({
    enabled: cartPopupEnabled,
    desktopEnabled: cartPopupDesktop,
    mobileEnabled: cartPopupMobile,
    isMobile: isMobileViewport(),
    isCartPage: isCartPage(),
    allowDrawer: allowDrawer && isCartDrawerOpen(),
    itemCount: effectiveCartItemCount(),
    authenticated: storefrontAuthenticated,
    suppressed: isSuppressed(),
    popupOpen: !modal.hidden,
    checkoutInProgress,
    autoTriggered: checkAutoTriggered ? autoTriggered : false,
  });

  // A removal is intentional shopper input, not an abandonment prompt. It must
  // be available for authenticated shoppers and must never inherit the seven-day
  // cart-exit dismissal cooldown.
  const isRemovalPopupEligible = ({ allowDrawer = false } = {}) => (
    cartPopupEnabled
    && !checkoutInProgress
    && modal.hidden
    && (isCartPage() || (allowDrawer && isCartDrawerOpen()))
  );

  // On touch devices, intercept a logged-in shopper's deliberate navigation
  // away from a non-empty cart. Their bag is already captured, so this is a
  // lightweight reminder rather than another OTP or consent request.
  const isSavedBagReminderEligible = () => (
    cartPopupEnabled
    && storefrontAuthenticated
    && isMobileViewport()
    && isCartPage()
    && effectiveCartItemCount() > 0
    && !checkoutInProgress
    && modal.hidden
  );

  const canAutoTriggerCartPopup = ({ allowDrawer = false } = {}) => {
    if (!isPopupEligibleBase({ allowDrawer })) return false;
    if (sessionChecked) return authStatus !== "authenticated" && (authStatus === "unauthenticated" || !hasAuthHint());
    return false;
  };

  const openCartExitPopup = ({ allowDrawer = false } = {}) => {
    if (!isPopupEligibleBase({ allowDrawer })) return false;
    autoTriggered = true;
    pendingAutoTrigger = null;
    cancelScheduledCartPopup();
    capture().catch(() => null);
    showPopup(null, "cart");
    return true;
  };

  const triggerCartExitPopup = async ({ allowDrawer = false } = {}) => {
    if (!cart) await readCart().catch(() => null);
    if (!isPopupEligibleBase({ allowDrawer })) return;

    if (!sessionChecked || authStatus === "checking") {
      pendingAutoTrigger = { allowDrawer };
      await Promise.race([refreshSession(), pause(1500)]);
      if (storefrontAuthenticated) {
        pendingAutoTrigger = null;
        return;
      }
      if (!sessionChecked && hasAuthHint()) {
        return;
      }
      if (canAutoTriggerCartPopup({ allowDrawer }) || (!sessionChecked && !hasAuthHint())) {
        openCartExitPopup({ allowDrawer });
      }
      return;
    }

    if (canAutoTriggerCartPopup({ allowDrawer })) {
      openCartExitPopup({ allowDrawer });
    }
  };

  const scheduleCartFallbackTimer = (waitMs = null, { allowDrawer = false } = {}) => {
    if (!cartPopupEnabled || (!isCartPage() && !allowDrawer)) return;
    if (storefrontAuthenticated || isSuppressed() || checkoutInProgress || autoTriggered || !modal.hidden) return;
    if (waitMs === null && scheduledCartTimer) return;
    cancelScheduledCartPopup();
    const targetWait = waitMs === null ? Math.max(0, delay - (Date.now() - cartPageEnteredAt)) : waitMs;
    scheduledCartTimer = setTimeout(() => {
      scheduledCartTimer = null;
      if (isBusyInteracting()) {
        scheduleCartFallbackTimer(3000, { allowDrawer });
        return;
      }
      triggerCartExitPopup({ allowDrawer });
    }, targetWait);
  };

  const applyAuthState = (session) => {
    const loginTrigger = host.querySelector?.("[data-identity-login]");
    const accountTrigger = host.querySelector?.("[data-identity-account]");
    sessionChecked = true;
    lastSessionCheckAt = Date.now();
    if (session && session.authenticated === true) {
      authStatus = "authenticated";
      storefrontAuthenticated = true;
      sessionUnavailableRetries = 0;
      setAuthHint(true);
      const stalePendingAction = pendingAbandonedAction;
      pendingAbandonedAction = null;
      pendingAutoTrigger = null;
      cancelScheduledCartPopup();
      if (!modal.hidden && popupContext === "cart") {
        modal.hidden = true;
        replayAbandonedAction(stalePendingAction);
      }
      if (loginTrigger) loginTrigger.hidden = true;
      if (accountTrigger) {
        accountTrigger.style.display = "inline-block";
        accountTrigger.textContent = session.name || session.maskedPhone || "My Account";
      }
      if (cart?.token) claimCurrentCartIfAuthenticated(cart);
      return true;
    }
    authStatus = session ? "unauthenticated" : "unavailable";
    storefrontAuthenticated = false;
    if (session) {
      lastClaimedCartToken = "";
      setAuthHint(false);
      sessionUnavailableRetries = 0;
    }
    if (loginTrigger) loginTrigger.hidden = false;
    if (accountTrigger) {
      accountTrigger.style.display = "none";
      accountTrigger.textContent = "My Account";
    }
    if (pendingAutoTrigger) {
      const queued = pendingAutoTrigger;
      if (session || !hasAuthHint()) {
        pendingAutoTrigger = null;
        openCartExitPopup(queued);
      }
    } else if (!autoTriggered && (session || !hasAuthHint())) {
      if (isCartPage() && effectiveCartItemCount() > 0) scheduleCartFallbackTimer();
      else if (isCartDrawerOpen() && effectiveCartItemCount() > 0) scheduleCartFallbackTimer(null, { allowDrawer: true });
    }
    if (!session && sessionUnavailableRetries < 1) {
      sessionUnavailableRetries += 1;
      setTimeout(() => { if (authStatus === "unavailable") refreshSession({ force: true }); }, 3000);
    }
    return false;
  };

  const refreshSession = ({ force = false } = {}) => {
    if (!force && sessionCheckInFlight) return sessionCheckInFlight;
    const url = new URL("/account/api/session", accountUrl).toString();
    const fetchOptions = { credentials: "include", cache: "no-store" };
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") fetchOptions.signal = AbortSignal.timeout(12000);
    const req = fetch(url, fetchOptions)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => applyAuthState(data || null))
      .catch(() => applyAuthState(null));
    sessionCheckInFlight = req;
    req.finally(() => { if (sessionCheckInFlight === req) sessionCheckInFlight = null; });
    return req;
  };

  const openAccountOrLogin = async (trigger = document.activeElement) => {
    if (accountClickInFlight) return;
    accountClickInFlight = true;
    capture().catch(() => null);
    try {
      const isAuth = await Promise.race([
        refreshSession({ force: true }),
        hasAuthHint() ? pause(8000).then(() => null) : pause(1800).then(() => false),
      ]);
      if (isAuth && storefrontAuthenticated) {
        go();
      } else {
        showPopup(trigger, "login");
      }
    } finally {
      accountClickInFlight = false;
    }
  };

  const findCartRemoveControl = (target) => {
    const direct = target.closest?.(CART_REMOVE_CONTROL);
    if (direct && direct.closest?.(CART_CONTAINER_SELECTOR)) return direct;
    const ariaRemove = target.closest?.("[aria-label*='Remove' i]");
    if (ariaRemove && ariaRemove.closest?.(CART_CONTAINER_SELECTOR)) return ariaRemove;
    const minus = target.closest?.("quantity-input button[name='minus']");
    if (minus && minus.closest?.(CART_CONTAINER_SELECTOR)) {
      const qtyInput = minus.closest("quantity-input")?.querySelector?.("input");
      if (qtyInput && Number(qtyInput.value) <= 1) return minus;
    }
    return null;
  };

  const interceptAbandonedAction = async (triggerEl, action, { allowDrawer = false, context = "cart" } = {}) => {
    pendingAbandonedAction = action;
    autoTriggered = true;
    pendingAutoTrigger = null;
    cancelScheduledCartPopup();
    capture().catch(() => null);

    if (sessionChecked) {
      if (context !== "removal" && context !== "saved" && (storefrontAuthenticated || (authStatus === "unavailable" && hasAuthHint()))) {
        const current = pendingAbandonedAction;
        pendingAbandonedAction = null;
        autoTriggered = false;
        replayAbandonedAction(current);
        return;
      }
      showPopup(triggerEl, context);
      return;
    }

    const [isAuth] = await Promise.all([
      Promise.race([refreshSession(), pause(1200).then(() => null)]),
      !cart ? readCart().catch(() => null) : Promise.resolve(cart),
    ]);
    if (context !== "removal" && context !== "saved" && (isAuth === true || storefrontAuthenticated || (!sessionChecked && hasAuthHint()))) {
      const current = pendingAbandonedAction;
      pendingAbandonedAction = null;
      autoTriggered = false;
      replayAbandonedAction(current);
      return;
    }
    if ((context === "removal"
      ? !isRemovalPopupEligible({ allowDrawer })
      : context === "saved"
        ? !isSavedBagReminderEligible()
        : !isPopupEligibleBase({ allowDrawer, checkAutoTriggered: false }))) {
      const current = pendingAbandonedAction;
      pendingAbandonedAction = null;
      autoTriggered = false;
      replayAbandonedAction(current);
      return;
    }
    showPopup(triggerEl, context);
  };

  document.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    const target = event.target;
    if (bypassClickForElement && (target === bypassClickForElement || bypassClickForElement.contains?.(target) || target.closest?.("cart-remove-button") === bypassClickForElement)) {
      bypassClickForElement = null;
      return;
    }
    if (target.closest?.(CHECKOUT_CONTROL)) {
      checkoutInProgress = true;
      pendingAbandonedAction = null;
      pendingAutoTrigger = null;
      cancelScheduledCartPopup();
      return;
    }
    const accountControl = target.closest?.(`[data-identity-login], [data-identity-account], ${ACCOUNT_CONTROL}`);
    if (accountControl) {
      event.preventDefault();
      if (accountControl.hasAttribute?.("data-identity-account") || accountControl.matches?.(ACCOUNT_CONTROL)) {
        openAccountOrLogin(accountControl);
      } else {
        capture().catch(() => null);
        showPopup(accountControl, "login");
      }
      return;
    }

    const removeControl = findCartRemoveControl(target);
    if (removeControl) {
      const inDrawer = Boolean(removeControl.closest?.("cart-drawer, #CartDrawer, .cart-drawer"));
      if (pendingAbandonedAction?.type === "remove") {
        event.preventDefault();
        event.stopImmediatePropagation?.();
        return;
      }
      if (isRemovalPopupEligible({ allowDrawer: inDrawer })) {
        event.preventDefault();
        event.stopPropagation?.();
        event.stopImmediatePropagation?.();
        recordEvent("removal.intercepted", { context: "removal" });
        interceptAbandonedAction(removeControl, { type: "remove", element: removeControl }, { allowDrawer: inDrawer, context: "removal" })
          .catch(() => {
            // Never leave a shopper trapped when the popup/session path fails.
            const pending = pendingAbandonedAction;
            pendingAbandonedAction = null;
            autoTriggered = false;
            recordEvent("removal.popup_failed", { context: "removal", outcome: "proceeded" });
            replayAbandonedAction(pending);
          });
      }
      return;
    }

    if (isCartPage() && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      const link = target.closest?.("a[href]");
      if (link && link.getAttribute?.("target") !== "_blank" && !link.hasAttribute?.("download")) {
        const rawHref = link.getAttribute?.("href") || "";
        if (rawHref && !rawHref.startsWith("#") && !/^(mailto|tel|javascript):/i.test(rawHref)) {
          let destUrl;
          try { destUrl = new URL(rawHref, location.origin || "https://www.fashionpur.com"); } catch { destUrl = null; }
          if (destUrl && destUrl.origin === (location.origin || "https://www.fashionpur.com") && !/^\/cart\/?$/.test(destUrl.pathname) && !destUrl.pathname.startsWith("/cart/change") && !destUrl.pathname.startsWith("/checkout")) {
            const savedBagReminder = isSavedBagReminderEligible();
            if ((isPopupEligibleBase({ allowDrawer: false }) && !(sessionChecked && storefrontAuthenticated)) || savedBagReminder) {
              event.preventDefault();
              interceptAbandonedAction(link, { type: "navigate", href: destUrl.toString() }, {
                allowDrawer: false,
                context: savedBagReminder ? "saved" : "cart",
              });
            }
          }
        }
      }
    }
  }, true);

  document.addEventListener("submit", (event) => {
    if (!(event.target instanceof Element)) return;
    const submitter = event.submitter instanceof Element ? event.submitter : null;
    if (submitter?.closest(CHECKOUT_CONTROL) || event.target.matches("form[action*='/cart']") && submitter?.getAttribute("name") === "checkout") {
      checkoutInProgress = true;
      cancelScheduledCartPopup();
    }
  }, true);

  if (isCartPage()) {
    document.addEventListener("mouseout", (event) => {
      if (isMobileViewport() || !cartPopupExitIntent) return;
      if (!popupState.isDesktopExitIntent({
        clientY: event.clientY,
        hasRelatedTarget: Boolean(event.relatedTarget),
        busyInteracting: isBusyInteracting(),
      })) return;
      if (sessionChecked) {
        if (!canAutoTriggerCartPopup()) return;
      } else if (!isPopupEligibleBase()) {
        return;
      }
      cancelScheduledCartPopup();
      triggerCartExitPopup();
    });
  }

  const originalFetch = window.fetch;
  window.fetch = function (...args) {
    const result = originalFetch.apply(this, args);
    const url = String(args[0] instanceof Request ? args[0].url : args[0]);
    if (/\/cart\/(add|change|update|clear)(\.js)?(\?|$)/.test(url)) {
      result.finally(() => {
        scheduleCartCapture(250, { force: true });
        broadcast?.postMessage({ type: "cart_changed" });
      });
    }
    return result;
  };
  for (const eventName of ["cart:updated", "cart:change", "cart-update"]) {
    document.addEventListener(eventName, () => scheduleCartCapture(250, { force: true }));
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") capture({ keepalive: true });
    else if (Date.now() - lastSessionCheckAt > 5000) refreshSession();
  });
  window.addEventListener("pageshow", (event) => {
    if (event?.persisted) {
      refreshSession({ force: true });
      capture();
    }
  });
  window.addEventListener("focus", () => {
    if (Date.now() - lastSessionCheckAt > 5000) refreshSession();
  });
  window.addEventListener("pagehide", () => { capture({ keepalive: true }); });
  window.addEventListener("storage", (event) => {
    if (event.key === DISMISS && isSuppressed()) cancelScheduledCartPopup();
  });
  broadcast?.addEventListener("message", (event) => {
    if (event.data?.type === "dismissed" && isSuppressed()) cancelScheduledCartPopup();
    if (event.data?.type === "cart_changed") scheduleCartCapture(400);
    if (event.data?.type === "authenticated") {
      applyAuthState({ authenticated: true, maskedPhone: event.data.maskedPhone, name: event.data.name });
    }
    if (event.data?.type === "logged_out") {
      applyAuthState({ authenticated: false });
    }
  });

  let wasDrawerOpen = false;
  new MutationObserver(() => {
    const openDrawer = isCartDrawerOpen();
    if (openDrawer && !wasDrawerOpen) {
      readCart().then(() => {
        if (isPopupEligibleBase({ allowDrawer: true })) {
          cartPageEnteredAt = Date.now();
          scheduleCartFallbackTimer(delay, { allowDrawer: true });
        }
        capture().catch(() => null);
      });
    } else if (!openDrawer && wasDrawerOpen && !isCartPage()) {
      cancelScheduledCartPopup();
    }
    wasDrawerOpen = openDrawer;
  }).observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ["open", "class"] });

  const bootParams = new URLSearchParams(location.search);
  const returnedFromLogout = bootParams.has("identity_logged_out");
  const requestedLogin = bootParams.has("identity_login");
  if (returnedFromLogout || requestedLogin) {
    bootParams.delete("identity_logged_out");
    bootParams.delete("identity_login");
    const nextSearch = bootParams.toString();
    try {
      history?.replaceState?.(null, "", `${location.pathname}${nextSearch ? `?${nextSearch}` : ""}${location.hash || ""}`);
    } catch { /* Ignore history restrictions. */ }
    if (returnedFromLogout) {
      setAuthHint(false);
      applyAuthState({ authenticated: false });
      broadcast?.postMessage({ type: "logged_out" });
    }
  }

  refreshSession({ force: returnedFromLogout || requestedLogin }).then((isAuth) => {
    if (requestedLogin && !isAuth && modal.hidden) {
      showPopup(null, "login");
    }
    if (!isAuth && isCartPage() && effectiveCartItemCount() > 0 && canAutoTriggerCartPopup()) {
      scheduleCartFallbackTimer();
    }
  });

  readCart().then(() => {
    if (isCartPage() && effectiveCartItemCount() > 0 && isPopupEligibleBase()) {
      scheduleCartFallbackTimer();
    }
    capture().catch(() => null);
  });
})();
