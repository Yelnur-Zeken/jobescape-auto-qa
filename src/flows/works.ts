import { join } from "node:path";
import type { Page } from "playwright";
import type { CheckResult, PageDecision, PageObservation, RunReport, Verdict } from "../types.js";
import {
  UPSELL_META,
  UPSELL_OVERRIDE_URL,
  UPSELL_OVERRIDE_URL_DECLINE,
  type PurchaseMechanic,
  type UpsellVersion,
} from "../config/versions.js";
import { STRIPE_CARDS, UPSELL_EVENTS } from "../config/checklist.js";
import { EventCapture } from "../lib/events.js";
import { aggregateVerdict } from "../lib/report.js";
import { checkAllImagesLoaded, checkPageReachable } from "../checks/dom.js";
import { checkEventFired } from "../checks/events.js";
import { assertHostAllowed } from "../lib/safety.js";

export interface RunCheckWorksOpts {
  artifactsDir: string;
  syntheticEmail: string;
  variant: "standard" | "chase";
  events: EventCapture;
  version: UpsellVersion;
  decisions?: PageDecision[];
}

// Path-walker scenario. Drives the upsell flow by per-page decisions:
//   buy             — click buy on standard, expect purchase events
//   skip_chase_buy  — skip standard, advance through chase modal, buy on chase
//   skip_chase_skip — skip standard, advance through chase modal, skip on chase
// After each page is resolved, advance to the next upsell page (via post-
// purchase modal Continue if we bought, or naturally if we full-skipped) and
// snapshot what we land on. Records empirical observations rather than
// validating against an expected price manifest — what's "right" lives in the
// QAer's head; the report shows what was true on the page.
export async function runCheckWorksScenario(
  page: Page,
  version: UpsellVersion,
  opts: RunCheckWorksOpts,
): Promise<RunReport> {
  const startedAt = new Date().toISOString();
  const meta = UPSELL_META[version];
  const decisions = opts.decisions ?? Array.from({ length: meta.pages }, () => "buy" as PageDecision);
  const targetUrl = UPSELL_OVERRIDE_URL(version);
  assertHostAllowed(targetUrl);

  const observations: PageObservation[] = [];
  const checks: CheckResult[] = [];
  opts.events.clear();

  await page.goto(targetUrl, { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("load", { timeout: 30_000 }).catch(() => {});
  await page.waitForTimeout(3_000);

  observations.push(await snapshotPage(page, opts.events, opts.artifactsDir, 0));
  checks.push(await checkPageReachable(page, "/additional_offer"));
  checks.push(await checkAllImagesLoaded(page));
  checks.push(checkEventFired(opts.events, UPSELL_EVENTS.view));

  // Walk decisions, one per upsell page.
  for (let i = 0; i < decisions.length; i++) {
    const decision = decisions[i]!;
    const isLast = i === decisions.length - 1;
    const stepChecks = await applyDecision(page, opts, observations, decision, i + 1);
    checks.push(...stepChecks);

    const lastStep = stepChecks[stepChecks.length - 1];
    if (lastStep && lastStep.verdict === "fail") break;

    if (!isLast) {
      // Move to the next upsell page. After buy → click "Continue" on success
      // modal. After full skip → page already navigated by the skip click.
      const advance = await advanceToNextPage(page, opts.events, decision);
      checks.push({
        id: `advance_to_page_${i + 2}`,
        description: `Advance from page ${i + 1} to page ${i + 2}`,
        verdict: advance.verdict,
        details: advance.details,
      });
      if (advance.verdict !== "pass") break;
      observations.push(await snapshotPage(page, opts.events, opts.artifactsDir, observations.length));
    }
  }

  // One last snapshot of wherever we ended up (post-purchase / post-skip
  // landing page, or the next funnel surface like /welcome).
  await page.waitForTimeout(2_000);
  observations.push(await snapshotPage(page, opts.events, opts.artifactsDir, observations.length));

  // DOM/event price cross-check per observation. If DOM has no $-prices at
  // all, we've left the upsell pages (post-flow /welcome / /app surface) —
  // mark ambiguous, not fail.
  for (const obs of observations) {
    if (obs.eventAmount == null) continue;
    const expected = `$${obs.eventAmount.toFixed(2)}`;
    if (obs.domPrices.length === 0) {
      checks.push({
        id: `dom_event_price_match_p${obs.index}`,
        description: `p${obs.index} (order=${obs.upsellOrder} chase=${obs.chase}): DOM matches event amount ${expected}`,
        verdict: "ambiguous",
        details: "DOM has no prices — likely post-flow surface, skipping cross-check",
      });
      continue;
    }
    const matched = obs.domPrices.includes(expected);
    checks.push({
      id: `dom_event_price_match_p${obs.index}`,
      description: `p${obs.index} (order=${obs.upsellOrder} chase=${obs.chase}): DOM matches event amount ${expected}`,
      verdict: matched ? "pass" : "fail",
      details: matched
        ? `Found ${expected} in DOM`
        : `Event says ${expected} but DOM had [${obs.domPrices.join(", ")}]`,
      evidence: { measuredValue: obs.domPrices, expectedValue: expected },
    });
  }

  const verdict: Verdict = aggregateVerdict(checks.map((c) => c.verdict));

  return {
    runId: opts.artifactsDir.split("/").pop() || "unknown",
    startedAt,
    finishedAt: new Date().toISOString(),
    upsellVersion: version,
    variant: opts.variant,
    scenario: `check_works:${decisions.join(",")}`,
    syntheticEmail: opts.syntheticEmail,
    checks,
    capturedEvents: opts.events.list(),
    observations,
    verdict,
    artifactsDir: opts.artifactsDir,
  };
}

async function applyDecision(
  page: Page,
  opts: RunCheckWorksOpts,
  observations: PageObservation[],
  decision: PageDecision,
  pageNum: number,
): Promise<CheckResult[]> {
  const events = opts.events;
  const checks: CheckResult[] = [];
  observations[observations.length - 1]!.decisionTaken = decision;

  if (decision === "buy") {
    return [...checks, ...(await doBuy(page, events, pageNum, "standard", UPSELL_META[opts.version].mechanic))];
  }

  if (decision === "skip") {
    // Plain skip — page has no chase variant. Click skip and let the next
    // step (either next-page view or flow-end) settle.
    const beforeViews = countEvent(events, UPSELL_EVENTS.view);
    const skip = await clickSkip(page);
    checks.push({
      id: `skip_clicked_p${pageNum}`,
      description: `p${pageNum}: Skip clicked (no-chase variant)`,
      verdict: skip.verdict,
      details: skip.details,
    });
    if (skip.verdict !== "pass") return checks;
    await waitForEventCount(events, UPSELL_EVENTS.skipClick, beforeViews + 1, 10_000);
    checks.push(checkEventFired(events, UPSELL_EVENTS.skipClick));
    // Next page or flow-end — wait briefly for either a new view event or
    // a URL change away from /additional_offer.
    await page.waitForTimeout(3_000);
    return checks;
  }

  // Both skip-chase paths: skip standard → chase modal Continue → snapshot
  // chase variant → buy or skip on chase.
  const beforeViews = countEvent(events, UPSELL_EVENTS.view);
  const skipResult = await clickSkip(page);
  checks.push({
    id: `skip_clicked_p${pageNum}`,
    description: `p${pageNum}: Skip clicked on standard variant`,
    verdict: skipResult.verdict,
    details: skipResult.details,
  });
  if (skipResult.verdict !== "pass") return checks;

  await waitForEventCount(events, UPSELL_EVENTS.skipClick, 1, 10_000);
  checks.push(checkEventFired(events, UPSELL_EVENTS.skipClick));

  // Chase modal: a "Continue" CTA that opens the chase variant. The exact
  // text varies — fall back to "the largest visible button" if needed.
  await page.waitForTimeout(1_500);
  const continueResult = await clickChaseModalContinue(page);
  checks.push({
    id: `chase_modal_continue_p${pageNum}`,
    description: `p${pageNum}: chase modal Continue clicked`,
    verdict: continueResult.verdict,
    details: continueResult.details,
  });
  if (continueResult.verdict !== "pass") return checks;

  // Wait for the chase view event (chase: true) on the same page order.
  const gotChaseView = await waitForViewWithChase(events, true, beforeViews, 15_000);
  checks.push({
    id: `chase_view_p${pageNum}`,
    description: `p${pageNum}: pr_webapp_upsell_view fired with chase=true`,
    verdict: gotChaseView ? "pass" : "fail",
  });
  if (!gotChaseView) return checks;

  observations.push(await snapshotPage(page, events, opts.artifactsDir, observations.length));
  observations[observations.length - 1]!.decisionTaken = decision === "skip_chase_buy" ? "buy" : "skip";

  if (decision === "skip_chase_buy") {
    return [...checks, ...(await doBuy(page, events, pageNum, "chase", UPSELL_META[opts.version].mechanic))];
  }

  // skip_chase_skip: click skip on the chase variant. Skip-on-chase IS what
  // triggers the page advance, so we wait for the next view event right here
  // — by the time applyDecision returns, the next page's view has fired
  // (otherwise advanceToNextPage's count would race it).
  const beforeChaseSkipViews = countEvent(events, UPSELL_EVENTS.view);
  const skipChase = await clickSkip(page);
  checks.push({
    id: `skip_chase_clicked_p${pageNum}`,
    description: `p${pageNum}: Skip clicked on chase variant`,
    verdict: skipChase.verdict,
    details: skipChase.details,
  });
  if (skipChase.verdict !== "pass") return checks;
  const advanced = await waitForEventCount(
    events,
    UPSELL_EVENTS.view,
    beforeChaseSkipViews + 1,
    20_000,
  );
  checks.push({
    id: `next_view_after_skip_chase_p${pageNum}`,
    description: `p${pageNum}: next view event arrived after skip-on-chase`,
    verdict: advanced ? "pass" : "ambiguous",
    details: advanced
      ? `View count grew from ${beforeChaseSkipViews}`
      : `No new view in 20s — flow may have ended (e.g., last page)`,
  });
  return checks;
}

// Buy click + wait for purchase events. Mechanic-aware:
//   one_click   — single click → expect purchase_click + successful_purchase.
//   double_confirmation (PayPal-channel upsells like u15.1.x) — first click
//     fires payment_intent_click and opens a "Confirm your payment" modal
//     with another Confirm Payment button inside; click it → purchase_click +
//     successful_purchase.
//   scroll_gated_one_click (PayPal-channel upsells like u1.1.3_claude) — buy
//     button is gated until user scrolls past the price. Pre-scroll click
//     scrolls page to price (no purchase events). Post-scroll click is a
//     plain one_click. Walker scrolls the price-bearing element into view
//     before clicking, then runs the one_click flow.
//   two_click — handled at the page level by the path-walker (each page has
//     its own one_click flow), so this function still runs as one_click.
async function doBuy(
  page: Page,
  events: EventCapture,
  pageNum: number,
  variant: "standard" | "chase",
  mechanic: PurchaseMechanic,
): Promise<CheckResult[]> {
  const checks: CheckResult[] = [];
  const beforeSuccess = countEvent(events, UPSELL_EVENTS.purchaseSuccess);
  const beforeClick = countEvent(events, UPSELL_EVENTS.purchaseClick);
  const beforeIntent = countEvent(events, UPSELL_EVENTS.paymentIntent);

  if (mechanic === "scroll_gated_one_click") {
    const scroll = await scrollPriceIntoView(page);
    checks.push({
      id: `scroll_to_price_p${pageNum}_${variant}`,
      description: `p${pageNum} ${variant}: scroll past price (gate satisfied)`,
      verdict: scroll.verdict,
      details: scroll.details,
    });
    // Settle layout after scroll so the buy button's pointer-events / state
    // updates land before we click.
    await page.waitForTimeout(800);
  }

  const click = await clickBuyButton(page);
  checks.push({
    id: `buy_button_clicked_p${pageNum}_${variant}`,
    description: `p${pageNum} ${variant}: buy button clickable`,
    verdict: click.verdict,
    details: click.details,
  });
  if (click.verdict !== "pass") return checks;

  if (mechanic === "double_confirmation") {
    // First click triggered the intent — confirm the event and find the
    // confirm-popup's CTA.
    const gotIntent = await waitForEventCount(events, UPSELL_EVENTS.paymentIntent, beforeIntent + 1, 10_000);
    checks.push({
      id: `payment_intent_click_p${pageNum}_${variant}`,
      description: `p${pageNum} ${variant}: pr_webapp_upsell_payment_intent_click fired`,
      verdict: gotIntent ? "pass" : "fail",
    });

    // Wait for the "Confirm your payment" popup to render, then click its
    // Confirm Payment button (DIFFERENT from the page-level one we just clicked).
    await page.waitForTimeout(1_500);
    const popupClick = await clickConfirmInPopup(page);
    checks.push({
      id: `confirm_in_popup_p${pageNum}_${variant}`,
      description: `p${pageNum} ${variant}: Confirm Payment in popup clicked`,
      verdict: popupClick.verdict,
      details: popupClick.details,
    });
    if (popupClick.verdict !== "pass") return checks;
  }

  const gotClickEvent = await waitForEventCount(events, UPSELL_EVENTS.purchaseClick, beforeClick + 1, 10_000);
  checks.push({
    id: `purchase_click_p${pageNum}_${variant}`,
    description: `p${pageNum} ${variant}: pr_webapp_upsell_purchase_click fired`,
    verdict: gotClickEvent ? "pass" : "fail",
  });

  const gotSuccess = await waitForEventCount(events, UPSELL_EVENTS.purchaseSuccess, beforeSuccess + 1, 30_000);
  checks.push({
    id: `successful_purchase_p${pageNum}_${variant}`,
    description: `p${pageNum} ${variant}: pr_webapp_upsell_successful_purchase fired`,
    verdict: gotSuccess ? "pass" : "fail",
    details: `Captured ${countEvent(events, UPSELL_EVENTS.purchaseSuccess)} successful_purchase events total`,
  });
  return checks;
}

// Move from current upsell page to the next. Branches by what just happened:
//  - We bought (last decision was buy or skip_chase_buy) → success modal
//    is up; click its Continue/primary CTA to navigate.
//  - We fully skipped (skip_chase_skip) → the skip click already kicked off
//    navigation; we just wait for it to settle.
async function advanceToNextPage(
  page: Page,
  events: EventCapture,
  lastDecision: PageDecision,
): Promise<{ verdict: Verdict; details: string }> {
  if (lastDecision === "skip_chase_skip" || lastDecision === "skip") {
    // Already advanced inside applyDecision (skip click triggers nav).
    return { verdict: "pass", details: `auto-advanced via ${lastDecision}` };
  }
  // Bought (buy or skip_chase_buy) — success modal CTA needs to be clicked.
  const beforeViews = countEvent(events, UPSELL_EVENTS.view);
  await page.waitForTimeout(1_500);
  const cta = await clickPostPurchaseModalCta(page);
  if (cta.verdict !== "pass") return cta;
  const arrived = await waitForEventCount(events, UPSELL_EVENTS.view, beforeViews + 1, 20_000);
  return arrived
    ? { verdict: "pass", details: `Modal CTA → next page view event arrived (${cta.details})` }
    : { verdict: "fail", details: `Clicked modal CTA (${cta.details}) but no new view in 20s` };
}

async function waitForViewWithChase(
  events: EventCapture,
  expectChase: boolean,
  beforeCount: number,
  timeoutMs: number,
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const views = events.list().filter((e) => e.name === UPSELL_EVENTS.view);
    for (let i = beforeCount; i < views.length; i++) {
      const chase = views[i]?.payload?.chase;
      if (chase === expectChase) return true;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function snapshotPage(
  page: Page,
  events: EventCapture,
  artifactsDir: string,
  index: number,
): Promise<PageObservation> {
  const screenshotPath = join(artifactsDir, `page-${index}.png`);
  await page.screenshot({ path: screenshotPath, fullPage: true });

  const url = page.url();
  const domPrices = await page.evaluate(() => {
    const text = document.body.innerText;
    const matches = Array.from(text.matchAll(/\$\s?\d+(?:\.\d{1,2})?/g)).map((m) => m[0].replace(/\s/g, ""));
    return Array.from(new Set(matches));
  });
  const viewEvents = events.list().filter((e) => e.name === UPSELL_EVENTS.view);
  const latest = viewEvents[viewEvents.length - 1];
  const payload = (latest?.payload ?? {}) as Record<string, unknown>;
  return {
    index,
    url,
    upsellOrder: typeof payload.upsell_order === "number" ? payload.upsell_order : null,
    chase: typeof payload.chase === "boolean" ? payload.chase : null,
    upsellVersion: typeof payload.upsell_version === "string" ? payload.upsell_version : null,
    eventAmount: typeof payload.upsell_amount === "number" ? payload.upsell_amount : null,
    domPrices,
    screenshotPath,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Click helpers
// ─────────────────────────────────────────────────────────────────────────────

const BUY_BUTTON_RX = /(confirm payment|continue payment|buy(?:\s+&\s+unlock|\s+now)?|get my plan|claim my plan|unlock|add to (my )?plan|i want|confirm purchase)/i;
const SKIP_BUTTON_RX = /^(skip|no thanks|maybe later|i don'?t want|no, ?i)/i;
const CHASE_MODAL_CONTINUE_RX = /(continue|yes|i want|let'?s go|wait|got it|get started|claim|see (the )?offer|show me|view (the )?offer)/i;
const POST_PURCHASE_MODAL_RX = /(continue|next|let'?s go|open|view|done|got it|proceed|finish|yes)/i;

async function clickBuyButton(page: Page): Promise<{ verdict: Verdict; details: string }> {
  return clickFromCandidates(page, BUY_BUTTON_RX, "buy", { preferLargest: true });
}

// Click the Confirm Payment button INSIDE the double_confirmation popup.
// The popup renders as a [role=dialog]; we scope the search to it so we
// don't accidentally re-click the page-level Confirm Payment.
async function clickConfirmInPopup(page: Page): Promise<{ verdict: Verdict; details: string }> {
  const start = Date.now();
  while (Date.now() - start < 15_000) {
    const tagged = await page.evaluate(() => {
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(
        (d) => (d as HTMLElement).offsetParent,
      );
      if (!dialogs.length) return false;
      // Use the most recently-opened dialog (last in DOM order).
      const dialog = dialogs[dialogs.length - 1] as HTMLElement;
      const candidates = Array.from(
        dialog.querySelectorAll('button, [role="button"], a'),
      ) as HTMLElement[];
      const re = /confirm payment|complete payment|pay now|proceed/i;
      const matched = candidates.filter(
        (el) => el.offsetParent && re.test((el.textContent || "").trim()),
      );
      if (!matched.length) return false;
      matched[0]!.setAttribute("data-qaauto-popup-confirm", "1");
      return true;
    });
    if (tagged) {
      try {
        await page
          .locator('[data-qaauto-popup-confirm="1"]')
          .first()
          .click({ timeout: 8_000 });
        await page.evaluate(() =>
          document
            .querySelectorAll("[data-qaauto-popup-confirm]")
            .forEach((el) => el.removeAttribute("data-qaauto-popup-confirm")),
        );
        return { verdict: "pass", details: "Clicked Confirm Payment in popup" };
      } catch (err) {
        return {
          verdict: "fail",
          details: `Popup-confirm click threw: ${(err as Error).message.slice(0, 120)}`,
        };
      }
    }
    await page.waitForTimeout(500);
  }
  return {
    verdict: "fail",
    details: "double_confirmation popup didn't show a Confirm Payment button within 15s",
  };
}

// Satisfy the scroll_gated_one_click gate: scroll the price-bearing element
// into view so the buy button transitions to its active one_click state. We
// look for any visible element whose text matches a $-price (e.g. "$69.99").
// Picks the first such element below the buy button (or the most prominent
// price box) and scrolls it to viewport center.
async function scrollPriceIntoView(
  page: Page,
): Promise<{ verdict: Verdict; details: string }> {
  const result = await page.evaluate(() => {
    const priceRx = /\$\d+(?:[.,]\d{2})?/;
    const all = Array.from(document.querySelectorAll("body *")) as HTMLElement[];
    const candidates = all.filter((el) => {
      if (!el.offsetParent) return false;
      const text = (el.textContent || "").trim();
      if (!text || text.length > 80) return false;
      return priceRx.test(text);
    });
    if (!candidates.length) return { ok: false, reason: "no $-priced element found" };
    candidates.sort((a, b) => {
      const ar = a.getBoundingClientRect();
      const br = b.getBoundingClientRect();
      return ar.top - br.top;
    });
    const target = candidates[0]!;
    target.scrollIntoView({ behavior: "instant" as ScrollBehavior, block: "center" });
    return { ok: true, reason: `scrolled to "${(target.textContent || "").trim().slice(0, 40)}"` };
  });
  return result.ok
    ? { verdict: "pass", details: result.reason }
    : { verdict: "ambiguous", details: result.reason };
}

async function clickSkip(page: Page): Promise<{ verdict: Verdict; details: string }> {
  // Skip is usually a small link/button in the header — pick the first match,
  // not the largest.
  return clickFromCandidates(page, SKIP_BUTTON_RX, "skip", { preferLargest: false });
}

async function clickChaseModalContinue(page: Page): Promise<{ verdict: Verdict; details: string }> {
  return clickFromCandidates(page, CHASE_MODAL_CONTINUE_RX, "chase-continue", { preferLargest: true });
}

async function clickPostPurchaseModalCta(page: Page): Promise<{ verdict: Verdict; details: string }> {
  return clickFromCandidates(page, POST_PURCHASE_MODAL_RX, "post-purchase-modal", { preferLargest: true });
}

interface ClickStrategy {
  preferLargest: boolean;
}

async function clickFromCandidates(
  page: Page,
  rx: RegExp,
  label: string,
  strategy: ClickStrategy,
): Promise<{ verdict: Verdict; details: string }> {
  const start = Date.now();
  while (Date.now() - start < 15_000) {
    const result = await page.evaluate(
      ({ source, preferLargest, attr }) => {
        const re = new RegExp(source.pattern, source.flags);
        const candidates = Array.from(
          document.querySelectorAll('button, [role="button"], a'),
        ) as HTMLElement[];
        const visible = candidates.filter((el) => el.offsetParent && (el.textContent || "").trim());
        const matched = visible
          .filter((el) => re.test((el.textContent || "").trim()))
          .map((el) => ({ el, r: el.getBoundingClientRect() }));
        if (!matched.length) return { tagged: null, allTexts: visible.map((el) => (el.textContent || "").trim().slice(0, 60)) };
        const sorted = preferLargest
          ? matched.sort((a, b) => b.r.width * b.r.height - a.r.width * a.r.height)
          : matched;
        sorted[0]!.el.setAttribute(attr, "1");
        return { tagged: (sorted[0]!.el.textContent || "").trim().slice(0, 60), allTexts: [] };
      },
      { source: { pattern: rx.source, flags: rx.flags }, preferLargest: strategy.preferLargest, attr: `data-qaauto-${label}` },
    );

    if (result.tagged) {
      try {
        await page.locator(`[data-qaauto-${label}="1"]`).first().click({ timeout: 8_000 });
        await page.evaluate((attr) => {
          document.querySelectorAll(`[${attr}]`).forEach((el) => el.removeAttribute(attr));
        }, `data-qaauto-${label}`);
        return { verdict: "pass", details: `Clicked: "${result.tagged}"` };
      } catch (err) {
        return { verdict: "fail", details: `Click threw: ${(err as Error).message.slice(0, 120)}` };
      }
    }
    await page.waitForTimeout(500);
  }
  const dump = await page.evaluate(() => {
    const candidates = Array.from(
      document.querySelectorAll('button, [role="button"], a'),
    ) as HTMLElement[];
    return candidates
      .filter((el) => el.offsetParent && (el.textContent || "").trim())
      .map((el) => (el.textContent || "").trim().slice(0, 80))
      .slice(0, 30);
  });
  return {
    verdict: "fail",
    details: `No visible ${label} matching ${rx}. Visible: ${dump.join(" | ")}`,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Event-counter helpers
// ─────────────────────────────────────────────────────────────────────────────

function countEvent(events: EventCapture, name: string): number {
  return events.list().filter((e) => e.name === name).length;
}

async function waitForEventCount(
  events: EventCapture,
  name: string,
  targetCount: number,
  timeoutMs: number,
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (countEvent(events, name) >= targetCount) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

// ─────────────────────────────────────────────────────────────────────────────
// Scenario: check_already_purchased
//   Buy page 1 → reload (instead of clicking the success-modal Continue) →
//   the upsell page should now show an "already purchased" modal → click its
//   primary CTA → assert the flow advances (next view event or URL change).
// ─────────────────────────────────────────────────────────────────────────────
export async function runCheckAlreadyPurchasedScenario(
  page: Page,
  version: UpsellVersion,
  opts: RunCheckWorksOpts,
): Promise<RunReport> {
  const startedAt = new Date().toISOString();
  const targetUrl = UPSELL_OVERRIDE_URL(version);
  assertHostAllowed(targetUrl);

  const observations: PageObservation[] = [];
  const checks: CheckResult[] = [];
  opts.events.clear();

  await page.goto(targetUrl, { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("load", { timeout: 30_000 }).catch(() => {});
  await page.waitForTimeout(3_000);
  observations.push(await snapshotPage(page, opts.events, opts.artifactsDir, 0));
  checks.push(await checkPageReachable(page, "/additional_offer"));
  checks.push(await checkAllImagesLoaded(page));
  checks.push(checkEventFired(opts.events, UPSELL_EVENTS.view));

  // Step 1: buy page 1 normally to get into the post-purchase state.
  checks.push(...(await doBuy(page, opts.events, 1, "standard", UPSELL_META[opts.version].mechanic)));
  await page.waitForTimeout(2_500);

  // Step 2: reload the page WITHOUT clicking the success-modal Continue.
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForLoadState("load", { timeout: 30_000 }).catch(() => {});
  await page.waitForTimeout(3_000);
  observations.push(await snapshotPage(page, opts.events, opts.artifactsDir, observations.length));

  // Step 3: click Buy AGAIN. This is what triggers the "Already purchased"
  // modal + the pr_webapp_upsell_unsuccessful_purchase event. For
  // scroll_gated_one_click versions, satisfy the gate first by scrolling the
  // price into view (otherwise the click is consumed as scroll and no events
  // fire).
  const beforeFails = countEvent(opts.events, UPSELL_EVENTS.purchaseFail);
  const beforeClicks = countEvent(opts.events, UPSELL_EVENTS.purchaseClick);
  if (UPSELL_META[version].mechanic === "scroll_gated_one_click") {
    await scrollPriceIntoView(page);
    await page.waitForTimeout(800);
  }
  const buyAgain = await clickBuyButton(page);
  checks.push({
    id: "buy_again_after_reload",
    description: "Buy button clicked again after reload",
    verdict: buyAgain.verdict,
    details: buyAgain.details,
  });
  if (buyAgain.verdict !== "pass") {
    return finalizeReport(version, opts, observations, checks, "check_already_purchased", startedAt);
  }

  // Step 4: wait for the unsuccessful_purchase event (the "Already purchased"
  // marker) within ~25s. Also confirm a purchase_click event fired (i.e. the
  // click reached the backend).
  const gotClick = await waitForEventCount(opts.events, UPSELL_EVENTS.purchaseClick, beforeClicks + 1, 10_000);
  checks.push({
    id: "purchase_click_after_reload",
    description: "pr_webapp_upsell_purchase_click fired after second buy",
    verdict: gotClick ? "pass" : "fail",
  });
  const gotFail = await waitForEventCount(opts.events, UPSELL_EVENTS.purchaseFail, beforeFails + 1, 25_000);
  checks.push({
    id: "already_purchased_unsuccessful_event",
    description: "pr_webapp_upsell_unsuccessful_purchase fired (already-purchased signal)",
    verdict: gotFail ? "pass" : "fail",
    details: `Captured ${countEvent(opts.events, UPSELL_EVENTS.purchaseFail)} unsuccessful_purchase events`,
  });

  // Step 5: visual confirmation — the "Already purchased" modal text should
  // be on screen now. Permissive match.
  await page.waitForTimeout(2_000);
  observations.push(await snapshotPage(page, opts.events, opts.artifactsDir, observations.length));
  const modalText = await page.evaluate(() => {
    const text = document.body.innerText.toLowerCase();
    const phrases = ["already purchased", "already own", "you've already", "purchased earlier"];
    const hit = phrases.find((p) => text.includes(p));
    return hit ?? null;
  });
  checks.push({
    id: "already_purchased_modal_text",
    description: '"Already purchased"-style text visible on page',
    verdict: modalText ? "pass" : "ambiguous",
    details: modalText ? `Found: "${modalText}"` : "No 'already purchased' phrase matched — visual review needed",
  });

  // Step 6: dismiss the modal and assert the user advances to the next page.
  const dismissRx = /(continue|ok|got it|next|proceed|go to|let'?s go|view|open)/i;
  const beforeViews = countEvent(opts.events, UPSELL_EVENTS.view);
  const dismiss = await clickFromCandidates(page, dismissRx, "already-purchased-dismiss", { preferLargest: true });
  checks.push({
    id: "already_purchased_modal_dismissed",
    description: "Already-purchased modal CTA clicked",
    verdict: dismiss.verdict,
    details: dismiss.details,
  });
  if (dismiss.verdict === "pass") {
    const start = Date.now();
    let advanced = false;
    while (Date.now() - start < 20_000) {
      if (countEvent(opts.events, UPSELL_EVENTS.view) > beforeViews) {
        advanced = true;
        break;
      }
      if (!page.url().includes(`upsell_version=${version}`)) {
        advanced = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    checks.push({
      id: "advanced_after_already_purchased_dismiss",
      description: "After dismissing already-purchased modal: advanced to next surface",
      verdict: advanced ? "pass" : "ambiguous",
      details: `final URL: ${page.url()}`,
    });
    observations.push(await snapshotPage(page, opts.events, opts.artifactsDir, observations.length));
  }

  const verdict = aggregateVerdict(checks.map((c) => c.verdict));
  return {
    runId: opts.artifactsDir.split("/").pop() || "unknown",
    startedAt,
    finishedAt: new Date().toISOString(),
    upsellVersion: version,
    variant: opts.variant,
    scenario: "check_already_purchased",
    syntheticEmail: opts.syntheticEmail,
    checks,
    capturedEvents: opts.events.list(),
    observations,
    verdict,
    artifactsDir: opts.artifactsDir,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Scenario: check_decline
//   Funnel was already paid with the *decline* test card 4123… (which is a
//   Solidgate "succeeds first charge, declines on subsequent charges" pattern
//   — see funnel-walker `--funnel-card decline`). On upsell with the
//   `&paywall=solidgate` flag, clicking buy attempts to recharge the saved
//   card → backend declines → a "Payment declined"-style popup appears and
//   `pr_webapp_upsell_unsuccessful_purchase` fires.
// ─────────────────────────────────────────────────────────────────────────────
export async function runCheckDeclineScenario(
  page: Page,
  version: UpsellVersion,
  opts: RunCheckWorksOpts,
): Promise<RunReport> {
  const startedAt = new Date().toISOString();
  const targetUrl = UPSELL_OVERRIDE_URL_DECLINE(version);
  assertHostAllowed(targetUrl);

  const observations: PageObservation[] = [];
  const checks: CheckResult[] = [];
  opts.events.clear();

  await page.goto(targetUrl, { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("load", { timeout: 30_000 }).catch(() => {});
  await page.waitForTimeout(3_000);
  observations.push(await snapshotPage(page, opts.events, opts.artifactsDir, 0));
  checks.push(await checkPageReachable(page, "/additional_offer"));
  checks.push(checkEventFired(opts.events, UPSELL_EVENTS.view));

  // Click buy. The page uses the saved card from registration — which the
  // caller seeded with 4123… — so the backend retry-charge declines.
  const beforeFails = countEvent(opts.events, UPSELL_EVENTS.purchaseFail);
  const beforeClicks = countEvent(opts.events, UPSELL_EVENTS.purchaseClick);
  const buy = await clickBuyButton(page);
  checks.push({
    id: "buy_button_clicked_decline",
    description: "Buy button clickable on decline-mode upsell",
    verdict: buy.verdict,
    details: buy.details,
  });
  if (buy.verdict !== "pass") {
    return finalizeReport(version, opts, observations, checks, "check_decline", startedAt);
  }

  const gotClick = await waitForEventCount(opts.events, UPSELL_EVENTS.purchaseClick, beforeClicks + 1, 10_000);
  checks.push({
    id: "purchase_click_decline",
    description: "pr_webapp_upsell_purchase_click fired",
    verdict: gotClick ? "pass" : "fail",
  });

  const gotFail = await waitForEventCount(opts.events, UPSELL_EVENTS.purchaseFail, beforeFails + 1, 45_000);
  checks.push({
    id: "unsuccessful_purchase_event",
    description: "pr_webapp_upsell_unsuccessful_purchase fired",
    verdict: gotFail ? "pass" : "fail",
    details: `Captured ${countEvent(opts.events, UPSELL_EVENTS.purchaseFail)} unsuccessful_purchase events`,
  });

  // Visual confirmation — the decline popup contains a "decline"-style word.
  await page.waitForTimeout(2_000);
  observations.push(await snapshotPage(page, opts.events, opts.artifactsDir, observations.length));
  const declineText = await page.evaluate(() => {
    const text = document.body.innerText.toLowerCase();
    const phrases = ["decline", "failed", "couldn't process", "could not", "try again", "unsuccessful"];
    const hit = phrases.find((p) => text.includes(p));
    return hit ?? null;
  });
  checks.push({
    id: "decline_popup_text",
    description: "Decline-style text visible on the popup",
    verdict: declineText ? "pass" : "ambiguous",
    details: declineText ? `Found: "${declineText}"` : "No decline-style word matched — visual review",
  });

  // Verify a retry path is offered. The popup CTA varies — could be Retry,
  // Try again, Change card, Cancel, Got it, OK, Close. We accept any of
  // them as evidence that a path forward exists.
  const retryRx = /(retry|try again|try another|use another|different card|update|change card|cancel|close|got it|^ok$|back)/i;
  const retryFound = await page.evaluate((source) => {
    const re = new RegExp(source.pattern, source.flags);
    const candidates = Array.from(
      document.querySelectorAll('button, [role="button"], a'),
    ) as HTMLElement[];
    return candidates.some(
      (el) => el.offsetParent && re.test((el.textContent || "").trim()),
    );
  }, { pattern: retryRx.source, flags: retryRx.flags });
  checks.push({
    id: "retry_button_present",
    description: "Retry / try-again CTA visible after decline",
    verdict: retryFound ? "pass" : "ambiguous",
    details: retryFound ? "Retry-style button found" : "No retry CTA matched — visual review",
  });

  return finalizeReport(version, opts, observations, checks, "check_decline", startedAt);
}

function finalizeReport(
  version: UpsellVersion,
  opts: RunCheckWorksOpts,
  observations: PageObservation[],
  checks: CheckResult[],
  scenario: string,
  startedAt: string,
): RunReport {
  const verdict = aggregateVerdict(checks.map((c) => c.verdict));
  return {
    runId: opts.artifactsDir.split("/").pop() || "unknown",
    startedAt,
    finishedAt: new Date().toISOString(),
    upsellVersion: version,
    variant: opts.variant,
    scenario,
    syntheticEmail: opts.syntheticEmail,
    checks,
    capturedEvents: opts.events.list(),
    observations,
    verdict,
    artifactsDir: opts.artifactsDir,
  };
}
