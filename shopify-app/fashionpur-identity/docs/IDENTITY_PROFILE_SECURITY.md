# Identity and profile security

- OTP requests are server-side, rate-limited by IP and E.164 phone, and expire.
- MSG91 is called only from the server; browser code has no MSG91 credential.
- The development mock accepts a local test code only with `OTP_PROVIDER=mock`;
  production must reject that provider.
- Production profile cookies use `__Secure-`, `HttpOnly`, `Secure`,
  `SameSite=Lax`, `Path=/`, and `Domain=.fashionpur.com` so the verified
  session is available to both the account service and the Fashionpur
  storefront. The previous host-only `__Host-` cookie is accepted only during
  the migration and is cleared on logout.
- Profile mutations require an authenticated session and CSRF token; responses
  are `Cache-Control: no-store`.
- The OTP login popup shows the WhatsApp notice before an OTP is requested. After
  successful provider verification, the server records the authoritative notice
  text, timestamp, source and consent version. A previous withdrawal is never
  reactivated by a future login; it is recorded only as `notice_presented`.
- This app does not send WhatsApp messages. Marketing automation must remain
  disabled until Fashionpur confirms that its MSG91 and Meta configurations
  allow this login notice to be used as WhatsApp marketing consent.
