(() => {
  const DEFAULT_OTP_LENGTH = 4;

  const digits = (value) => String(value ?? "").replace(/\D/g, "");

  function isOtpCode(value, length = DEFAULT_OTP_LENGTH) {
    return new RegExp(`^\\d{${length}}$`).test(String(value).trim());
  }

  function maskPhone(phone, dialingCode) {
    const number = digits(phone);
    const suffix = number.slice(-4);
    return `${dialingCode} ••••••${suffix}`;
  }

  function resetVerification() {
    return { stage: "number", requestId: null, phone: null, resendUntil: 0, consent: false, error: null };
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
    extractProviderError,
    isOtpCode,
    maskPhone,
    resetVerification,
    shopperError,
  };
})();
