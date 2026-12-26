import type { Config } from "@react-router/dev/config";

export default {
  allowedActionOrigins: [
    "account-staging.fashionpur.com",
    "account.fashionpur.com",
    "fashionpur-identity-test.vercel.app",
    "*.vercel.app",
    "localhost:*",
    "127.0.0.1:*",
  ],
} satisfies Config;
