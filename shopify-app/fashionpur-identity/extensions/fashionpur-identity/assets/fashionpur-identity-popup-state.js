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

  function shopperError(message) {
    const value = String(message ?? "").toLowerCase();
    if (/invalid|incorrect|expired|request a new code/.test(value)) {
      return "That code is incorrect or has expired. Request a new code.";
    }
    if (/network|connection|load/.test(value)) {
      return "We couldn't reach our verification service. Check your connection and try again.";
    }
    return "We couldn't verify your number. Please try again.";
  }

  window.FashionpurIdentityPopupState = {
    DEFAULT_OTP_LENGTH,
    isOtpCode,
    maskPhone,
    resetVerification,
    shopperError,
  };
})();
