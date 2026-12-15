# ADR-0100: Customer billing page — server-authoritative plan, checkout and payment result in the web app

- **Status:** Accepted (P9-08 part 2 of 2, the web part). Every policy choice below is interim and
  reversible (ROADMAP decision #90; the open items of decision #72 stay open).
- **Date:** 2026-12-15
- **Backlog:** P9-08 (#84). Builds on ADR-0074 (plans and prices), ADR-0076 (lifecycle), ADR-0078
  (settlement), ADR-0081 (coupons), ADR-0082 (checkout and billing API — part 1), ADR-0091
  (module switches) and ADR-0092 (gateway on/off).

## Context

ADR-0082 shipped the customer billing API and left "the web billing page (`/settings/billing`)
and its Playwright journeys 12–14" for a second PR. The provider callback already redirects to
`WEB_APP_URL/settings/billing?payment=succeeded|pending|failed`, a page that did not exist. The
API needed nothing new for the page: `GET /account/plan`, `GET /plans`,
`GET /billing/checkout/options`, `POST /billing/checkout`, `GET /billing/payments[/:id]`,
`POST /billing/subscription/cancel|resume` and `POST /billing/portal` cover every view and action.

## Decision

1. **One page, `/{locale}/settings/billing`** ("Plan and billing" in the settings list), static
   frame from the server and all data loaded in the browser after `AuthGate` (ADR-0020). Sections:
   the payment result (only after a return), the current plan, the plans on sale, the history.
   No API change, migration, job, env var or dependency.
2. **The server decides, the page shows.** Plan, state, prices and outcomes come from the API.
   Pure display rules in `lib/billing/state.ts` only pick which buttons and hints to show (cancel
   for trial / active with an end; resume for a manual-renewal subscription canceled but still in
   force; the provider portal for auto renewal; buying hinted away for `provider_subscription`,
   `canceled`, `suspended`, `open_ended`). A 409 `CHECKOUT_NOT_ALLOWED` shows its localized
   `details.reason`; every other error its `apiErrors` message.
3. **Checkout:** the body is `planKey`, `interval`, `currency`, an optional coupon normalised with
   the shared `normalizeCouponCode` (UX only) and a fresh `checkoutKey` UUID per press — never an
   amount. The browser then goes, in the same tab, to the `redirectUrl` the API returned, and only
   if it is `https:`.
4. **Return page, server as authority:** before leaving, the page keeps the payment id in
   `sessionStorage` (this tab only; an opaque id, not a credential or token). On return the
   `?payment=` value is **never read for the outcome** — its presence only opens the result
   section, which asks `GET /billing/payments/:id` every 3 s until the payment is not `pending`
   (at most 20 reads ≈ 1 minute), then re-reads the plan and history. Still pending after that,
   it says the payment is being confirmed (the hourly reconciliation settles it, ADR-0078). With
   no stored id (another tab, storage refused) it asks about the newest payment; with none it says
   there is nothing to check.
5. **Payments off:** while the `payments` module is switched off (ADR-0091) the page does not call
   `/billing/checkout/options` (503) and shows "payments aren't available"; the plan, history,
   cancel / resume and portal stay (a subscriber can always leave, as the API allows). With the
   module on, a currency whose gateway is not open (environment `none`, or an admin switch,
   ADR-0092 — it is missing from the options) keeps its prices visible with the buttons disabled.
6. **Online only:** payment, cancel, resume and portal buttons are disabled while the browser is
   offline, and nothing is queued (ADR-0069, #84 "payment actions require online connection").
7. **Money:** integer minor units become an exact decimal string and `Intl` formats it — no float
   division, no currency conversion, no sums across currencies; one currency at a time on screen.
   IRR (stored in rials) is shown as **Toman** (÷ 10, exact, locale digits) in both languages with
   the localized unit word; USD with the locale's currency format. The first currency shown is
   the last succeeded payment's (renewals must match it, ADR-0082 §4), else IRR for `fa` and USD
   for `en`, else the first offered (decision #70 (3) is open).
8. **Tests:** unit `lib/billing/billing.test.ts` (money, display rules, return outcome, refusal
   reasons, URL guard), component `components/billing/billing-view.test.tsx` (en/fa, checkout body,
   coupon normalisation, refusals, payments off, gateway closed, empty catalog, cancel confirm,
   resume, past due, portal, forged return, pending → succeeded, history, load error), route test
   (no user data in the server HTML), and Playwright `e2e/browser/billing.spec.ts` against the
   suite's real API **with no payment provider** (free plan, nothing on sale, forged
   `?payment=succeeded` shows no success, operator-granted Pro) in en and fa.

## Consequences

- With production on `PAYMENTS_PROVIDER=none` and the paid prices hidden placeholders (ADR-0074),
  the page shows the plan, an empty "not on sale" state and the history: nothing is chargeable
  until the owner sets real prices and activates a provider (ADR-0079/0080 checklists).
- **Still open for #84:** the sandbox purchase journeys of PRD §12 (12 subscribe, 13 entitlements,
  14 cancel) in Playwright need an offered price and a mock gateway in the browser suite (the
  `fake` provider redirects to `payments.fake.invalid`); the public pricing page needs `GET /plans`
  public (decision #64 (10), #72 (5)). Both are listed in decision #90.

## Alternatives considered

- **Trust `?payment=`** for the message: rejected — anyone can type it; the server is the authority.
- **Add the payment id to the callback redirect:** would need an API change and puts an id in the
  address bar and history; `sessionStorage` plus the newest-payment fallback is enough.
- **A separate `/billing/return` route:** the API already redirects to `/settings/billing`; one
  page keeps the callback contract unchanged.
