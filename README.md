# jobescape-auto-qa

Automated QA tool for jobescape upsell flows.

Status: **v0 in progress.** Architecture and reconnaissance are done end-to-end. The funnel walker drives the first 5 of 7 selling-page steps reliably in headless; the remaining 2 (Solidgate iframe payment + auth/register form) hit funnel error-pages deterministically in headless and need either (a) a backend `POST /api/qa/seed-user` endpoint, (b) headed-mode runs, or (c) further bot-detection bypass work to land. See *Known limitations* below.

## What works

- **Project scaffolding:** TypeScript + Playwright + Anthropic SDK, strict tsconfig, npm scripts, hostname allowlist (refuses prod hostnames).
- **Event capture (`src/lib/events.ts`):** intercepts analytics POSTs and recognises both shapes discovered during recon:
  - Funnel side: `POST funnels.jobescape.me/api/analytics?eventName=…` body `{eventName, eventProps, pathname}` (single)
  - Apsell side: `POST stage.jobescape.me/<page-path>` body `[{eventName, eventProps, deviceId, userId, query}]` (array)
- **DOM checks (`src/checks/dom.ts`):** page-reachable, images loaded, visible text, sticky CTA computed-style, no console errors.
- **Vision check stub (`src/checks/vision.ts`):** uses Claude Vision via `ANTHROPIC_API_KEY` to answer per-screenshot QA questions; falls back to `ambiguous` (never auto-pass) when no key.
- **Funnel walker steps 1–5 (`src/flows/register.ts`):** navigates selling page, fills email + name (React-controlled inputs), clicks See My Plan, scratches the canvas via synthetic pointer events, clicks Claim my discount.
- **Upsell scenario (`src/flows/upsell.ts`):** navigates to `?upsell_version=<vX>`, screenshots, runs DOM + event checks, generates JSON report.
- **CLI (`src/index.ts`):** `--version`, `--variant`, `--scenario`, `--headed` flags. Runs in fresh BrowserContext per run.

## What recon proved end-to-end

Walked the full funnel manually via Playwright MCP and confirmed:
1. `https://funnels.jobescape.me/chat-v3/email` → email step
2. Continue → name step
3. Continue → summary "See My Plan"
4. Click → scratch-card page (canvas, scratch via synthetic pointer events)
5. Claim my discount → selling page (Solidgate iframe preloaded at 0×0)
6. GET MY PLAN → Solidgate iframe expands; fill `4242 4242 4242 4242`, exp `12/30`, CVV `123`, click Confirm payment
7. Redirect to `https://stage.jobescape.me/auth/register?token=…&subscription=4Week`
8. Fill password + confirm + agree to terms + Create my account
9. Redirect to `https://stage.jobescape.me/additional_offer?source=register&upsell_version=<default>` — fires `pr_webapp_upsell_view`

Override the upsell version: `https://stage.jobescape.me/additional_offer?upsell_version=<vX>` while authed.
Decline test: append `&paywall=solidgate` and use card `4123212486997559`.

## Usage

```bash
# One-time setup
npm install
npx playwright install chromium

# Run a scenario
cp .env.example .env  # edit if you want to set ANTHROPIC_API_KEY
npm run qa -- --version u1.0.0 --variant standard --scenario check_ui

# Headed (visible browser; recommended for now — see limitations)
npm run qa:headed -- --version u1.0.0 --variant standard --scenario check_ui
```

Run artefacts live in `reports/<runId>/`: `report.json` plus screenshots.

## Known limitations (v0)

1. **Funnel walker is fragile in headless.** Steps 1–5 are reliable; the selling-page → Solidgate → register hand-off hits the funnel's `Small steps, big wins / This page didn't load as expected / Try again` recovery page deterministically. Investigated: real Playwright clicks on Claim, `?paywall=solidgate` query forcing, UA spoofing, `navigator.webdriver` hiding, paced waits between steps, Try-again recovery loop — none flipped the headless run from fail to consistently pass. Headed mode in recon walked the funnel cleanly. **Likely root cause:** the funnel's `pr_funnel_*` analytics commit is gated on a non-headless signal we haven't pinned down. A backend `seed-user` endpoint or a fresh A/B-test cohort would bypass this entirely.
2. **Only `check_ui` scenario implemented.** The other four (`check_success`, `check_decline`, `check_already_purchased`, `check_skip`) need the walker to land first; their pieces are mostly modular (`upsell_version` override, `&paywall=solidgate` for decline, expected-event sets in `src/config/checklist.ts`).
3. **Vision checks stubbed.** Wire `ANTHROPIC_API_KEY` and the Vision pipeline returns pass/fail/ambiguous; otherwise it returns `ambiguous`.
4. **No BigQuery cross-check.** v0 validates events from network intercept only (the user's event-checker extension and BQ are documented for v1).
5. **Channel-specific upsells.** The Upsells.xlsx lists upsells that route only via PayPal or Primer; those would need separate flows. v0 targets Solidgate-channel upsells.

## Next steps to unblock the walker

In priority order:
1. **Backend `POST /api/qa/seed-user`** that returns auth cookies + a fake-paid synthetic user. Cuts the walker from 5+ minutes to ~5 seconds and removes the entire funnel-fragility surface.
2. Until #1: run in **headed mode** (recon proved it walks cleanly), or capture a real user's post-payment auth state once and reuse it (violates "fresh user per case" but unblocks UI checks).
3. If we must keep headless: investigate why the funnel error-page fires deterministically — likely a server-side guard tied to a header / fingerprint we don't replicate. Worth one engineering hour with someone who knows the funnel's recovery middleware.

## Reconnaissance findings (selectors, payloads)

| What | Where |
|---|---|
| Email input | `input[placeholder*="email" i]` (visible) |
| Name input | `input[name="name"]` |
| Scratch canvas | `canvas` — drive via synthetic `pointerdown / pointermove* / pointerup` |
| Solidgate iframe | `iframe[name="solid-payment-form-iframe"]`, preloaded at 0×0 |
| Solidgate fields | `frameLocator(iframe).getByRole('textbox', { name: /credit card number/i })`, `/expiration date/i`, `/cvv/i` |
| Register form | `#password`, `#confirmPassword`, `#terms` (button-as-checkbox), `Create my account` |
| Upsell view event | `pr_webapp_upsell_view` payload includes `upsell_version`, `upsell_amount`, `chase`, `upsell_type`, `upsell_order` |
| Funnel events | `pr_funnel_email_page_view`, `pr_funnel_email_submit`, `pr_funnel_name_page_view`, `pr_funnel_name_submit`, `pr_funnel_get_plan_view`, `pr_funnel_click`, `pr_funnel_scratch_view`, `pr_funnel_click_scratch`, `pr_funnel_selling_page_view`, `pr_funnel_selling_page_click`, `pr_funnel_paywall_view`, `pr_funnel_paywall_purchase_click`, `pr_funnel_subscribe_front` |
| Analytics endpoint | `POST funnels.jobescape.me/api/analytics?eventName=…` (single) ; `POST stage.jobescape.me/<page-path>` (array) |

## Architecture decision: full walker vs backend seed (recap)

We chose the **hybrid** path: build the walker now (we did) and surface the seed-user endpoint as a follow-up unlock. The walker, once headless reliability lands, is a workable fallback when the seed endpoint is unavailable. Long-term cost of the walker (maintenance vs every funnel change) is the reason to keep the seed endpoint on the roadmap.
