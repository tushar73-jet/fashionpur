(() => {
  const DISMISS = "fashionpur_identity_popup_dismissed_until";
  const ACCOUNT_CONTROL = "#customer_login_link, a[href='/account'], a[href^='/account?'], .fp-mobile-nav a[href^='/account']";
  const host = document.querySelector("fashionpur-identity");
  const popupState = window.FashionpurIdentityPopupState;
  if (!host || !popupState) return;

  const endpoint = host.dataset.cartEndpoint;
  const accountUrl = host.dataset.accountUrl;
  const delay = Number(host.dataset.delay || 3000);
  const otpLength = Number(host.dataset.otpLength || popupState.DEFAULT_OTP_LENGTH);
  const testPopup = new URLSearchParams(location.search).has("identity_popup_test") || new URLSearchParams(location.search).has("identity_widget_test");
  let cart, requestId, phone, widgetConfig, widgetLoading, widgetInitializationError, resendUntil = 0, resendTimer, storefrontAuthenticated = false, otpState = "idle", opener;
  const cartClaimSecrets = new Map();

  const dismissalUntil = () => { try { return Number(localStorage.getItem(DISMISS) || 0); } catch { return 0; } };
  // Draft-theme testing must not require clearing mobile Safari/Chrome storage
  // after a shopper has dismissed the prompt. This query parameter is inert
  // unless explicitly present and is not used by normal shoppers.
  const canPrompt = () => !storefrontAuthenticated && (testPopup || Date.now() >= dismissalUntil());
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
  const capture = async () => {
    if (!endpoint) return null;
    const response = await fetch("/cart.js", { credentials: "same-origin" });
    if (!response.ok) return null;
    cart = await response.json();
    if (cart.token) {
      fetch(endpoint, {
        method: "POST", credentials: "same-origin",
        headers: { "content-type": "application/json", "x-fashionpur-cart-claim": secretFor(cart.token) },
        body: JSON.stringify(cart), keepalive: true,
      }).catch(() => {});
    }
    return cart;
  };
  const go = (path = "/account/profile") => {
    if (!accountUrl) return;
    const url = new URL(accountUrl, location.origin);
    url.pathname = path;
    url.searchParams.set("return_to", host.dataset.returnTo || location.pathname);
    if (cart?.token) url.searchParams.set("cart_token", cart.token);
    location.assign(url.toString());
  };

  const modal = document.createElement("section");
  modal.className = "fashionpur-otp";
  modal.hidden = true;
  modal.innerHTML = `<div class="fashionpur-otp__panel" role="dialog" aria-modal="true" aria-labelledby="fashionpur-otp-title"><button class="fashionpur-otp__close" type="button" aria-label="Close">×</button><p class="fashionpur-otp__brand">FASHIONPUR</p><section data-step="number"><h2 id="fashionpur-otp-title">Welcome to Fashionpur</h2><p class="fashionpur-otp__intro">Sign in or create your account</p><label class="fashionpur-otp__label" for="fashionpur-otp-phone">Mobile number</label><input class="fashionpur-otp__country" list="fashionpur-otp-countries" aria-label="Country or dialing code" autocomplete="off"><datalist id="fashionpur-otp-countries"><option data-code="IN" value="🇮🇳 India +91"><option data-code="US" value="🇺🇸 United States +1"><option data-code="CA" value="🇨🇦 Canada +1"><option data-code="GB" value="🇬🇧 United Kingdom +44"><option data-code="AE" value="🇦🇪 United Arab Emirates +971"><option data-code="SA" value="🇸🇦 Saudi Arabia +966"><option data-code="QA" value="🇶🇦 Qatar +974"><option data-code="KW" value="🇰🇼 Kuwait +965"><option data-code="BH" value="🇧🇭 Bahrain +973"><option data-code="OM" value="🇴🇲 Oman +968"><option data-code="DE" value="🇩🇪 Germany +49"><option data-code="FR" value="🇫🇷 France +33"><option data-code="IT" value="🇮🇹 Italy +39"><option data-code="ES" value="🇪🇸 Spain +34"><option data-code="NL" value="🇳🇱 Netherlands +31"><option data-code="BE" value="🇧🇪 Belgium +32"><option data-code="IE" value="🇮🇪 Ireland +353"><option data-code="SE" value="🇸🇪 Sweden +46"><option data-code="CH" value="🇨🇭 Switzerland +41"></datalist><input id="fashionpur-otp-phone" class="fashionpur-otp__phone" type="tel" placeholder="Enter mobile number" inputmode="tel" autocomplete="tel"><div id="fashionpur-msg91-captcha"></div><label class="fashionpur-otp__consent"><input type="checkbox"> Receive offers and updates on WhatsApp <span>(optional)</span></label><p class="fashionpur-otp__terms">By continuing, you agree to our Terms and Privacy Policy.</p></section><section data-step="code" hidden><h2>Verify your number</h2><p class="fashionpur-otp__intro">Enter the ${otpLength}-digit code sent to</p><p class="fashionpur-otp__destination" data-otp-destination></p><button class="fashionpur-otp__change" type="button">Change</button><label class="fashionpur-otp__label" for="fashionpur-otp-code">Verification code</label><input id="fashionpur-otp-code" class="fashionpur-otp__code" type="text" placeholder="${"– ".repeat(otpLength).trim()}" maxlength="${otpLength}" inputmode="numeric" autocomplete="one-time-code"></section><p class="fashionpur-otp__error" role="alert"></p><button class="fashionpur-otp__continue" type="button">Continue securely</button><button class="fashionpur-otp__dismiss" type="button">Not now</button><p class="fashionpur-otp__secure">Secure OTP login</p></div>`;
  document.body.append(modal);

  const button = modal.querySelector(".fashionpur-otp__continue");
  const phoneInput = modal.querySelector(".fashionpur-otp__phone");
  const countryInput = modal.querySelector(".fashionpur-otp__country");
  const codeInput = modal.querySelector(".fashionpur-otp__code");
  const error = modal.querySelector(".fashionpur-otp__error");
  const consent = modal.querySelector(".fashionpur-otp__consent input");
  const numberStep = modal.querySelector('[data-step="number"]');
  const codeStep = modal.querySelector('[data-step="code"]');
  const destination = modal.querySelector("[data-otp-destination]");
  const changeNumber = modal.querySelector(".fashionpur-otp__change");
  const countries = [...modal.querySelectorAll("#fashionpur-otp-countries option")];
  const countryOption = (value) => countries.find((option) => option.dataset.code === value || option.value === value);
  const suggested = countryOption(host.dataset.country) || countryOption("IN");
  countryInput.value = suggested.value;

  const dialingCode = () => {
    const selected = countryOption(countryInput.value)?.value.match(/\+(\d+)/)?.[1];
    if (!phone?.startsWith("+")) return `+${selected || "91"}`;
    const knownCodes = countries.map((option) => option.value.match(/\+(\d+)/)?.[1]).filter(Boolean).sort((left, right) => right.length - left.length);
    return `+${knownCodes.find((code) => phone.startsWith(`+${code}`)) || selected || "91"}`;
  };
  const setStep = (step) => {
    numberStep.hidden = step !== "number";
    codeStep.hidden = step !== "code";
    button.textContent = step === "number" ? "Continue securely" : "Verify & continue";
    if (step === "number") phoneInput.focus(); else codeInput.focus();
  };
  const showError = (item) => { error.textContent = popupState.shopperError(item?.message || item); };

  const dismiss = () => {
    clearInterval(resendTimer);
    modal.hidden = true;
    try { localStorage.setItem(DISMISS, String(Date.now() + 604800000)); } catch { /* Private browsing may block storage. */ }
    opener?.focus?.();
  };
  modal.querySelector(".fashionpur-otp__close").addEventListener("click", dismiss);
  modal.querySelector(".fashionpur-otp__dismiss").addEventListener("click", dismiss);
  const resetPopup = () => {
    const reset = popupState.resetVerification();
    clearInterval(resendTimer);
    requestId = reset.requestId;
    phone = reset.phone;
    resendUntil = reset.resendUntil;
    otpState = "idle";
    phoneInput.value = "";
    codeInput.value = "";
    consent.checked = reset.consent;
    resend.hidden = true;
    error.textContent = reset.error || "";
    setStep(reset.stage);
  };
  const showPopup = (trigger = document.activeElement) => {
    if (!modal.hidden) return;
    opener = trigger instanceof HTMLElement ? trigger : null;
    resetPopup();
    modal.hidden = false;
    phoneInput.focus();
  };
  changeNumber.addEventListener("click", () => { resetPopup(); phoneInput.focus(); });
  codeInput.addEventListener("input", () => { codeInput.value = codeInput.value.replace(/\D/g, "").slice(0, otpLength); });
  document.addEventListener("keydown", (event) => {
    if (modal.hidden || !(event instanceof KeyboardEvent)) return;
    if (event.key === "Escape") { event.preventDefault(); dismiss(); return; }
    if (event.key !== "Tab") return;
    const focusable = [...modal.querySelectorAll('button:not([disabled]), input:not([disabled]), a[href]')].filter((item) => !item.hidden && !item.closest('[hidden]'));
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
  const attemptId = () => crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const api = (path, body) => fetch(new URL(path, accountUrl).toString(), {
    method: "POST", credentials: "include", headers: { "content-type": "application/json", "x-fashionpur-attempt": attemptId() }, body: JSON.stringify(body),
  }).then(json);
  const getWidgetConfig = () => fetch(new URL("/account/api/otp/widget-config", accountUrl).toString(), { credentials: "include" }).then(json);
  // MSG91's browser SDK returns provider errors under `data.errors` in some
  // failure paths. Preserve its safe, shopper-facing message instead of
  // replacing it with an unhelpful generic error.
  const callbackError = (reason) => {
    const message = typeof reason === "string"
      ? reason
      : reason?.data?.errors || reason?.data?.message || reason?.message || reason?.error;
    return new Error(typeof message === "string" && message.trim() ? message : "MSG91 could not process this request.");
  };
  const asPromise = (call) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("verification service timed out")), 20000);
    const finish = (callback) => (value) => { clearTimeout(timer); callback(value); };
    try { call(finish(resolve), finish(reject)); } catch (error) { clearTimeout(timer); reject(error); }
  });
  const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
  const widgetData = () => typeof window.getWidgetData === "function" ? window.getWidgetData() : null;
  const waitForWidgetReady = async () => {
    for (let attempt = 0; attempt < 25; attempt += 1) {
      const data = widgetData();
      if (data) return data;
      await pause(100);
    }
    throw new Error("MSG91 Widget is still initializing. Please try again.");
  };
  // MSG91 returns its JWT at `access-token`; `message` is usually only a
  // shopper-facing success message and cannot be verified server-side.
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
  const loadWidget = async () => {
    if (window.sendOtp && window.verifyOtp && window.retryOtp) return widgetConfig;
    if (widgetLoading) return widgetLoading;
    widgetLoading = (async () => {
      widgetConfig = await getWidgetConfig();
      await new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = "https://verify.msg91.com/otp-provider.js";
        script.async = true;
        script.onload = resolve;
        script.onerror = () => reject(new Error("MSG91 could not load. Check your connection and try again."));
        document.head.append(script);
      });
      if (!window.initSendOTP) throw new Error("MSG91 Widget did not initialize.");
      // The SDK requires a success callback during initialisation. Method
      // callbacks below own the shopper-visible OTP state and errors.
      widgetInitializationError = null;
      window.initSendOTP({
        widgetId: widgetConfig.widgetId,
        tokenAuth: widgetConfig.tokenAuth,
        exposeMethods: true,
        captchaRenderId: "fashionpur-msg91-captcha",
        success: () => {},
        failure: (item) => { widgetInitializationError = callbackError(item).message; },
      });
      if (!window.sendOtp || !window.verifyOtp || !window.retryOtp) throw new Error("MSG91 Widget is not ready. Please try again.");
      await waitForWidgetReady();
      return widgetConfig;
    })();
    try { return await widgetLoading; } catch (item) { widgetLoading = null; throw item; }
  };
  const sendWidgetOtp = async () => {
    await loadWidget();
    if (widgetInitializationError) throw new Error(widgetInitializationError);
    const data = await asPromise((resolve, reject) => window.sendOtp(phone.slice(1), resolve, (item) => reject(callbackError(item))));
    requestId = data?.message || data?.requestId || data?.reqId || null;
    if (!requestId) throw new Error("MSG91 did not return an OTP request. Please try again.");
  };
  const retryWidgetOtp = async () => {
    await loadWidget();
    const data = await asPromise((resolve, reject) => window.retryOtp(retryChannel(), resolve, (item) => reject(callbackError(item)), requestId));
    requestId = data?.message || data?.requestId || data?.reqId || requestId;
  };
  const verifyWidgetOtp = async () => {
    const data = await asPromise((resolve, reject) => window.verifyOtp(codeInput.value.trim(), resolve, (item) => reject(callbackError(item)), requestId));
    const accessToken = extractAccessToken(data);
    if (!accessToken) throw new Error("MSG91 did not return a verified login token. Please request a new code.");
    const result = await api("/account/api/otp/widget-verify", {
      accessToken, consent: consent.checked, locale: navigator.language || null,
      cartToken: cart?.token, cartClaimSecret: cart?.token ? secretFor(cart.token) : null,
      returnPath: `${location.pathname}${location.search}`,
    });
    if (!result.handoffUrl) throw new Error("Fashionpur could not complete your secure sign-in. Please try again.");
    return result;
  };

  const resend = document.createElement("button");
  resend.type = "button";
  resend.hidden = true;
  resend.className = "fashionpur-otp__dismiss";
  codeInput.after(resend);
  const policyLinks = host.querySelector(".fashionpur-identity__policies");
  const terms = policyLinks?.querySelector("[data-identity-terms]");
  const privacy = policyLinks?.querySelector("[data-identity-privacy]");
  const termsCopy = modal.querySelector(".fashionpur-otp__terms");
  if (termsCopy && (terms || privacy)) {
    termsCopy.replaceChildren("By continuing, you agree to our ");
    if (terms) termsCopy.append(terms.cloneNode(true)); else termsCopy.append("Terms");
    termsCopy.append(" and ");
    if (privacy) termsCopy.append(privacy.cloneNode(true)); else termsCopy.append("Privacy Policy");
    termsCopy.append(".");
  }
  const countdown = () => {
    clearInterval(resendTimer);
    resend.hidden = false;
    resend.disabled = true;
    resendTimer = setInterval(() => {
      const seconds = Math.ceil((resendUntil - Date.now()) / 1000);
      if (seconds <= 0) {
        clearInterval(resendTimer);
        resend.disabled = false;
        resend.textContent = "Resend OTP";
      } else {
        resend.textContent = `Resend available in ${seconds}s`;
      }
    }, 250);
  };
  resend.addEventListener("click", async () => {
    if (otpState !== "awaiting-code") return;
    otpState = "resending";
    error.textContent = "";
    resend.disabled = true;
    resend.textContent = "Resending…";
    try {
      await retryWidgetOtp();
      resendUntil = Date.now() + 30000;
      countdown();
    } catch (item) {
      resend.disabled = false;
      resend.textContent = "Resend OTP";
      showError(item);
    } finally {
      if (otpState === "resending") otpState = "awaiting-code";
    }
  });

  button.addEventListener("click", async () => {
    error.textContent = "";
    if (otpState === "sending" || otpState === "resending" || otpState === "verifying") return;
    if (!requestId) {
      const raw = phoneInput.value.trim();
      const selected = countryOption(countryInput.value);
      if (!selected && !raw.startsWith("+")) {
        error.textContent = "Choose a country from the list, or enter the complete number with + country code.";
        return;
      }
      const selectedDialingCode = selected?.value.match(/\+(\d+)/)?.[1];
      phone = raw.startsWith("+") ? raw : `+${selectedDialingCode}${raw.replace(/\D/g, "")}`;
      if (!/^\+\d{7,15}$/.test(phone)) {
        error.textContent = "Enter a valid international mobile number.";
        return;
      }
      otpState = "sending";
      button.disabled = true;
      button.textContent = "Sending…";
      try {
        await sendWidgetOtp();
        otpState = "awaiting-code";
        destination.textContent = popupState.maskPhone(phone, dialingCode());
        setStep("code");
        resendUntil = Date.now() + 30000;
        countdown();
        codeInput.focus();
      } catch (item) {
        showError(item);
        button.textContent = "Continue securely";
      } finally {
        if (otpState === "sending") otpState = "idle";
        button.disabled = false;
      }
      return;
    }
    if (!popupState.isOtpCode(codeInput.value, otpLength)) {
      error.textContent = `Enter the ${otpLength}-digit code sent to your phone.`;
      return;
    }
    otpState = "verifying";
    button.disabled = true;
    button.textContent = "Verifying…";
    try {
      const result = await verifyWidgetOtp();
      clearInterval(resendTimer);
      // This is a top-level visit to the dedicated account origin. It sets an
      // HttpOnly cookie there; no reusable session credential is exposed here.
      location.assign(result.handoffUrl);
    } catch (item) {
      showError(item);
    } finally {
      if (otpState === "verifying") otpState = "awaiting-code";
      button.disabled = false;
      button.textContent = "Verify & continue";
    }
  });

  const openAccountOrLogin = () => capture().catch(() => null).finally(() => storefrontAuthenticated ? go() : showPopup());
  document.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    const target = event.target.closest(`[data-identity-login], [data-identity-account], ${ACCOUNT_CONTROL}`);
    if (!target) return;
    event.preventDefault();
    if (target.hasAttribute("data-identity-account") || target.matches(ACCOUNT_CONTROL)) openAccountOrLogin();
    else { capture().catch(() => null); showPopup(target); }
  });

  const changed = () => { capture(); };
  const originalFetch = window.fetch;
  window.fetch = function (...args) {
    const result = originalFetch.apply(this, args);
    const url = String(args[0] instanceof Request ? args[0].url : args[0]);
    if (/\/cart\/(add|change|update|clear)\.js/.test(url)) result.finally(() => setTimeout(changed, 250));
    return result;
  };
  const drawerOpened = () => document.querySelector("cart-drawer[open], .cart-drawer.is-open, #CartDrawer.is-open");
  new MutationObserver(() => {
    if (drawerOpened() && canPrompt()) capture().then(() => setTimeout(() => { if (canPrompt()) showPopup(); }, delay));
  }).observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ["open", "class"] });

  fetch(new URL("/account/api/session", accountUrl).toString(), { credentials: "include" }).then((response) => response.json()).then((session) => {
    storefrontAuthenticated = session.authenticated === true;
    if (storefrontAuthenticated) {
      host.querySelector("[data-identity-login]").hidden = true;
      const account = host.querySelector("[data-identity-account]");
      account.style.display = "inline-block";
      account.textContent = session.name || session.maskedPhone || "My Account";
    }
  }).catch(() => {});
  if (location.pathname === "/cart") capture().then(() => { if (canPrompt()) setTimeout(() => { if (canPrompt()) showPopup(); }, delay); });
})();
