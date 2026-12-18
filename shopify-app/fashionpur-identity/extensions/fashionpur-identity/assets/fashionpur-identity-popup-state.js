(() => {
  const DEFAULT_OTP_LENGTH = 4;
  const DEFAULT_CART_DELAY_SECONDS = 15;
  const DEFAULT_DISMISS_DAYS = 7;
  const DEFAULT_LOGIN_HEADING = "Welcome to Fashionpur";
  const DEFAULT_LOGIN_DESCRIPTION = "Sign in or create your account";
  const NYKAA_LOGIN_HEADING = "Log in or sign up";
  const NYKAA_LOGIN_DESCRIPTION = "Get personalised suggestions, offers & more";
  const DEFAULT_CART_HEADING = "Don't leave your favourites behind!";
  const DEFAULT_CART_DESCRIPTION = "Log in to save your shopping bag and continue shopping anytime.";
  const NYKAA_CART_DESCRIPTION = "Log in to save your shopping bag & get personalised offers";
  const DEFAULT_REMOVAL_HEADING = "Remove this item?";
  const DEFAULT_REMOVAL_DESCRIPTION = "You can keep it in your bag for now, or remove it when you're ready.";
  const DEFAULT_SAVED_BAG_HEADING = "Your bag is saved";
  const DEFAULT_SAVED_BAG_DESCRIPTION = "Continue shopping, or leave your bag here and come back whenever you're ready.";

  const digits = (value) => String(value ?? "").replace(/\D/g, "");

  function isOtpCode(value, length = DEFAULT_OTP_LENGTH) {
    return new RegExp(`^\\d{${length}}$`).test(String(value).trim());
  }

  function isValidMobileForDialingCode(rawPhone, dialingCode = "+91") {
    const raw = String(rawPhone ?? "").trim();
    if (!raw) return false;
    const onlyDigits = digits(raw);
    const codeDigits = digits(dialingCode) || "91";
    if (raw.startsWith("+")) {
      if (raw.startsWith("+91")) return /^91[6-9]\d{9}$/.test(onlyDigits);
      return /^\+\d{8,15}$/.test(`+${onlyDigits}`);
    }
    if (codeDigits === "91") {
      return /^[6-9]\d{9}$/.test(onlyDigits);
    }
    return /^\d{7,15}$/.test(onlyDigits);
  }

  function maskPhone(phone, dialingCode) {
    const number = digits(phone);
    const suffix = number.slice(-4);
    return `${dialingCode} ••••••${suffix}`;
  }

  function resetVerification() {
    return { stage: "number", requestId: null, phone: null, resendUntil: 0, consent: false, error: null };
  }

  function popupCopyForContext(context, options = {}) {
    const isNykaa = options.variant === "nykaa";
    if (context === "cart") {
      return {
        heading: String(options.cartHeading || "").trim() || DEFAULT_CART_HEADING,
        description: String(options.cartDescription || "").trim() || (isNykaa ? NYKAA_CART_DESCRIPTION : DEFAULT_CART_DESCRIPTION),
        submitLabel: isNykaa ? "Save my bag" : "Continue with OTP",
        consentSource: "cart-exit-popup",
        returnPathOverride: "/cart",
      };
    }
    if (context === "removal") {
      return {
        heading: DEFAULT_REMOVAL_HEADING,
        description: DEFAULT_REMOVAL_DESCRIPTION,
        submitLabel: "Keep in bag",
        consentSource: "cart-exit-popup",
        returnPathOverride: "/cart",
      };
    }
    if (context === "saved") {
      return {
        heading: DEFAULT_SAVED_BAG_HEADING,
        description: DEFAULT_SAVED_BAG_DESCRIPTION,
        submitLabel: "Continue shopping",
        consentSource: "cart-exit-popup",
        returnPathOverride: "/cart",
      };
    }
    return {
      heading: isNykaa ? NYKAA_LOGIN_HEADING : DEFAULT_LOGIN_HEADING,
      description: isNykaa ? NYKAA_LOGIN_DESCRIPTION : DEFAULT_LOGIN_DESCRIPTION,
      submitLabel: isNykaa ? "Get OTP" : "Continue securely",
      consentSource: "otp-login",
      returnPathOverride: null,
    };
  }

  function formatCartItemsPreview(cart, maxItems = 4) {
    const items = Array.isArray(cart?.items) ? cart.items : [];
    const totalCount = Number(cart?.item_count ?? items.reduce((sum, item) => sum + Number(item?.quantity || 0), 0));
    const totalPaise = Number(cart?.total_price ?? 0);
    const currency = String(cart?.currency || "INR").toUpperCase();
    const visible = items.slice(0, maxItems).map((item) => {
      const rawImg = item?.featured_image?.url || item?.image || "";
      let imageUrl = "";
      if (typeof rawImg === "string" && rawImg.trim()) {
        imageUrl = rawImg.startsWith("//") ? `https:${rawImg}` : rawImg;
      }
      return {
        title: String(item?.product_title || item?.title || "Item"),
        variantTitle: item?.variant_title && item.variant_title !== "Default Title" ? String(item.variant_title) : "",
        quantity: Math.max(1, Number(item?.quantity || 1)),
        imageUrl,
      };
    });
    const overflowCount = Math.max(0, items.length - visible.length);
    let formattedTotal = "";
    if (Number.isFinite(totalPaise) && totalPaise > 0) {
      const amount = Math.round(totalPaise / 100);
      formattedTotal = currency === "INR" ? `₹${amount.toLocaleString("en-IN")}` : `${currency} ${amount}`;
    }
    return {
      items: visible,
      overflowCount,
      itemCount: Number.isFinite(totalCount) ? totalCount : items.length,
      formattedTotal,
    };
  }

  function shouldTriggerCartPopup(state = {}) {
    if (!state.enabled) return false;
    if (!state.isCartPage && !state.allowDrawer) return false;
    if (!(Number(state.itemCount) > 0)) return false;
    if (state.authenticated) return false;
    if (state.suppressed) return false;
    if (state.popupOpen) return false;
    if (state.checkoutInProgress) return false;
    if (state.autoTriggered) return false;
    return state.isMobile ? Boolean(state.mobileEnabled) : Boolean(state.desktopEnabled);
  }

  function isDesktopExitIntent(eventLike = {}) {
    if (eventLike.hasRelatedTarget) return false;
    if (eventLike.busyInteracting) return false;
    const y = Number(eventLike.clientY);
    return Number.isFinite(y) && y <= 12;
  }

  function cartSignature(cart) {
    if (!cart || typeof cart !== "object" || !cart.token) return "";
    const items = Array.isArray(cart.items) ? cart.items : [];
    const lines = items
      .map((item) => `${item?.variant_id ?? item?.id ?? ""}:${Number(item?.quantity ?? 0)}`)
      .join(",");
    return `${cart.token}|${Number(cart.item_count ?? items.length)}|${Number(cart.total_price ?? 0)}|${cart.currency ?? ""}|${lines}`;
  }

  function extractProviderError(reason, fallback = "MSG91 could not process this request.") {
    const read = (item) => {
      if (typeof item === "string") return item.trim() || null;
      if (Array.isArray(item)) {
        for (const entry of item) {
          const text = read(entry);
          if (text) return text;
        }
        return null;
      }
      if (item && typeof item === "object") {
        for (const candidate of [item.data?.errors, item.data?.message, item.errors, item.message, item.error]) {
          const text = read(candidate);
          if (text) return text;
        }
      }
      return null;
    };
    return read(reason) || fallback;
  }

  function shopperError(message) {
    const value = String(message ?? "").toLowerCase();
    if (/complete the security check|captcha.*required/.test(value)) {
      return "Please complete the security check above before continuing.";
    }
    if (/captcha/.test(value)) {
      return "Security check failed or expired. Please complete the check again.";
    }
    if (/timed out/.test(value)) {
      return "The request took too long. Check for a message before trying again.";
    }
    if (/too many|retry limit|limit reached|limit exceeded|temporarily blocked|rate limit/.test(value)) {
      return "Too many code requests. Please wait a bit before trying again.";
    }
    if (/invalid widget|widget id|authentication|invalid authkey|invalid token|token is missing|not configured|not initialized|still initializing|not ready/.test(value)) {
      return "Verification is temporarily unavailable. Please try again later.";
    }
    if (/already verified/.test(value)) {
      return "This verification session has expired. Please request a new code.";
    }
    if (/invalid|incorrect|expired|wrong otp|not match|request a new code/.test(value)) {
      return "That code is incorrect or has expired. Request a new code.";
    }
    if (/network|connection|load|failed to fetch/.test(value)) {
      return "We couldn't reach our verification service. Check your connection and try again.";
    }
    return "We couldn't verify your number. Please try again.";
  }

  window.FashionpurIdentityPopupState = {
    DEFAULT_OTP_LENGTH,
    DEFAULT_CART_DELAY_SECONDS,
    DEFAULT_DISMISS_DAYS,
    DEFAULT_LOGIN_HEADING,
    DEFAULT_LOGIN_DESCRIPTION,
    NYKAA_LOGIN_HEADING,
    NYKAA_LOGIN_DESCRIPTION,
    DEFAULT_CART_HEADING,
    DEFAULT_CART_DESCRIPTION,
    NYKAA_CART_DESCRIPTION,
    DEFAULT_REMOVAL_HEADING,
    DEFAULT_REMOVAL_DESCRIPTION,
    DEFAULT_SAVED_BAG_HEADING,
    DEFAULT_SAVED_BAG_DESCRIPTION,
    cartSignature,
    extractProviderError,
    formatCartItemsPreview,
    isDesktopExitIntent,
    isOtpCode,
    isValidMobileForDialingCode,
    maskPhone,
    popupCopyForContext,
    resetVerification,
    shopperError,
    shouldTriggerCartPopup,
  };
})();
