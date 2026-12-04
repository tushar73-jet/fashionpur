/** Maps provider and application exceptions to shopper-safe OTP messages. */
export function shopperOtpError(error: unknown): string {
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  if (/invalid|incorrect|expired|could not validate this otp|verification result/.test(message)) {
    return "That code is incorrect or has expired. Request a new code.";
  }
  if (/too many/.test(message)) {
    return "Too many codes were requested. Please wait and try again.";
  }
  return "We couldn't complete your sign-in. Please try again.";
}
