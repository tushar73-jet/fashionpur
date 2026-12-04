# FashionPur Identity Stabilization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver a secure, branded, draft-theme-only FashionPur OTP login flow that is ready for staging acceptance testing.

**Architecture:** The Theme App Extension remains a vanilla-JavaScript client of MSG91’s Widget SDK. The browser submits only the Widget-issued access token to the React Router backend, which validates it server-side and creates a short-lived login handoff. UI behavior is isolated in the extension assets; provider/session contracts remain in the existing services and routes.

**Tech Stack:** Shopify Theme App Extension, vanilla JavaScript/CSS, React Router, TypeScript, Node test runner, Prisma/Supabase, MSG91 Widget SDK.

**Spec:** `docs/superpowers/specs/2026-12-04-identity-stabilization-design.md`

## Global Constraints

- Do not modify or publish `Fashionpur Dawn - Launch`.
- Do not alter Razorpay Magic Checkout, Shopify checkout, or native Shopify customer accounts.
- Keep `MSG91_AUTH_KEY` server-only; only the configured Widget ID/token may reach the storefront.
- WhatsApp marketing consent is optional and unchecked by default.
- Keep the target draft theme as `Magic Checkout - Copy of NEW COLOR DESIGN`.

## Review Focus

- A stale OTP request must be discarded when the shopper changes number.
- A provider success message without an access token must never authenticate a shopper.
- Resend must remain disabled until the cooldown ends and must preserve no outdated request state.
- A failed handoff after provider verification must give a recoverable message and never expose a session token.
- The pop-up must remain usable at narrow mobile widths and with keyboard focus.

---

### Task 1: Fold the MSG91 verification repair into the stabilization branch

**Files:**
- Modify: `app/services/msg91-widget.server.ts`
- Modify: `app/services/otp.server.ts`
- Test: `tests/identity.test.ts`

**Interfaces:**
- Consumes: MSG91 Widget access token and server-only `MSG91_AUTH_KEY`.
- Produces: a verified E.164 phone or a safe provider rejection.

- [ ] **Step 1: Write failing tests for access-token verification request format and runtime initialization.**
- [ ] **Step 2: Run `npm test -- tests/identity.test.ts` and confirm the tests fail on the pre-PR baseline.**
- [ ] **Step 3: Implement the minimal verifier and provider initialization repair.**
- [ ] **Step 4: Re-run `npm test -- tests/identity.test.ts` and confirm it passes.**

### Task 2: Make the popup state machine customer-ready

**Files:**
- Modify: `extensions/fashionpur-identity/assets/fashionpur-identity.js`
- Modify: `extensions/fashionpur-identity/assets/fashionpur-identity.css`
- Test: `tests/identity.test.ts`

**Interfaces:**
- Consumes: Widget SDK callbacks, widget access token, cart capture data.
- Produces: number entry, verification, change-number, resend, and handoff states.

- [ ] **Step 1: Write failing behavior tests for four-digit entry, masked confirmation, number changes, optional consent, and cooldown handling.**
- [ ] **Step 2: Run the focused tests and confirm their expected failures.**
- [ ] **Step 3: Implement the smallest state and markup changes that meet those behaviors.**
- [ ] **Step 4: Re-run the focused tests and confirm they pass.**

### Task 3: Make provider and session failures recoverable

**Files:**
- Modify: `extensions/fashionpur-identity/assets/fashionpur-identity.js`
- Modify: `app/routes/account.api.otp.widget-verify.ts`
- Test: `tests/identity.test.ts`

**Interfaces:**
- Consumes: provider rejection and failed handoff responses.
- Produces: safe shopper-facing failures with no reusable session credentials.

- [ ] **Step 1: Write failing tests for invalid/expired code and a failed session handoff.**
- [ ] **Step 2: Run the tests and confirm they fail for the intended missing behavior.**
- [ ] **Step 3: Implement safe error mapping and retry recovery.**
- [ ] **Step 4: Re-run the focused tests and confirm they pass.**

### Task 4: Verify the staging package

**Files:**
- Modify: `docs/TEST_CHECKLIST.md`
- Modify: `.env.example`

- [ ] **Step 1: Document exact staging-only MSG91, DNS, database, Shopify-account, cart, consent, and Razorpay checks.**
- [ ] **Step 2: Run `npm test`, `npm run lint`, `npm run typecheck`, and `npm run build`.**
- [ ] **Step 3: Record any configuration-dependent checks that cannot be proven locally.**
