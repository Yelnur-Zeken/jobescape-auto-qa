// Diagnostic probe: verify whether the FIRST click on "Confirm Payment" of
// u1.1.3_claude scrolls the user to the price (PM's hypothesis), or has no
// effect, or behaves differently. Distinct from the main check_works flow,
// which programmatically scrolls before clicking — here we want to observe
// the unaided click behavior.
//
// Steps:
//   1. Walk funnel + register, land on /additional_offer
//   2. Override URL to ?upsell_version=u1.1.3_claude
//   3. Snapshot pre-click state: scrollY, viewport, button rect, price visibility
//   4. Click "Confirm Payment" ONCE without any pre-scroll
//   5. Wait 3s; snapshot post-click state and capture any events fired
//   6. If no purchase events: click "Confirm Payment" a SECOND time, snapshot
//      events to confirm two-click pattern
//   7. Persist probe-report.json + screenshots
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config as loadEnv } from "dotenv";
import { chromium } from "playwright";
import { UPSELL_OVERRIDE_URL } from "../config/versions.js";
import { registerAndPayThroughFunnel } from "../flows/register.js";
import { EventCapture } from "../lib/events.js";

loadEnv();

const VERSION = "u1.1.3_claude" as const;
const PRICE_RX = /\$\d+(?:[.,]\d{2})?/;

async function snapshot(page: import("playwright").Page) {
  return page.evaluate((priceRxSrc) => {
    const priceRx = new RegExp(priceRxSrc);
    const scrollY = window.scrollY;
    const pageHeight = document.documentElement.scrollHeight;
    const viewportHeight = window.innerHeight;

    // Find the buy button (first visible element matching "Confirm Payment").
    const buttons = Array.from(
      document.querySelectorAll('button, [role="button"], a'),
    ) as HTMLElement[];
    const buy = buttons.find(
      (b) =>
        b.offsetParent !== null &&
        /confirm payment/i.test((b.textContent || "").trim()),
    );
    let buttonRect: { x: number; y: number; w: number; h: number } | null = null;
    let buttonInViewport = false;
    if (buy) {
      const r = buy.getBoundingClientRect();
      buttonRect = { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
      buttonInViewport = r.bottom > 0 && r.top < viewportHeight;
    }

    // Find the FIRST $-price element (probably the page-1 standard $69.99).
    const priceEls = (Array.from(document.querySelectorAll("body *")) as HTMLElement[]).filter(
      (el) => {
        if (!el.offsetParent) return false;
        const t = (el.textContent || "").trim();
        return t.length > 0 && t.length < 80 && priceRx.test(t);
      },
    );
    priceEls.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
    let firstPrice: { text: string; topAbs: number; topRel: number; inViewport: boolean } | null =
      null;
    if (priceEls.length) {
      const el = priceEls[0]!;
      const r = el.getBoundingClientRect();
      firstPrice = {
        text: (el.textContent || "").trim().slice(0, 80),
        topAbs: Math.round(r.top + window.scrollY),
        topRel: Math.round(r.top),
        inViewport: r.bottom > 0 && r.top < viewportHeight,
      };
    }

    // All visible $-prices for cross-check.
    const allPrices: string[] = [];
    for (const el of priceEls.slice(0, 12)) {
      const matches = (el.textContent || "").match(/\$\d+(?:[.,]\d{2})?/g);
      if (matches) for (const m of matches) if (!allPrices.includes(m)) allPrices.push(m);
    }

    return {
      scrollY,
      pageHeight,
      viewportHeight,
      buttonExists: !!buy,
      buttonText: buy ? (buy.textContent || "").trim().slice(0, 60) : null,
      buttonRect,
      buttonInViewport,
      firstPrice,
      domPrices: allPrices,
    };
  }, PRICE_RX.source);
}

async function clickConfirmPayment(page: import("playwright").Page) {
  return page.evaluate(() => {
    const buttons = Array.from(
      document.querySelectorAll('button, [role="button"], a'),
    ) as HTMLElement[];
    const candidates = buttons.filter(
      (b) =>
        b.offsetParent !== null &&
        /confirm payment/i.test((b.textContent || "").trim()),
    );
    if (!candidates.length) return { clicked: false, reason: "no Confirm Payment button" };
    // Pick the largest visible one (most prominent CTA).
    candidates.sort((a, b) => {
      const ar = a.getBoundingClientRect();
      const br = b.getBoundingClientRect();
      return br.width * br.height - ar.width * ar.height;
    });
    const target = candidates[0]!;
    target.click();
    return {
      clicked: true,
      reason: `clicked button at y=${Math.round(target.getBoundingClientRect().top)}`,
    };
  });
}

async function main() {
  const runId = `${Date.now()}-${randomBytes(2).toString("hex")}-probe-scroll-claude`;
  const dir = join(process.env.HOME || ".", "jobescape-auto-qa", "reports", runId);
  mkdirSync(dir, { recursive: true });

  console.log(`▶ probe ${runId}`);
  console.log(`  artifacts=${dir}`);

  const browser = await chromium.launch({
    headless: process.env.HEADED !== "1" ? true : false,
    args: ["--disable-blink-features=AutomationControlled"],
  });
  const context = await browser.newContext({
    locale: "en-US",
    viewport: { width: 1280, height: 720 },
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    deviceScaleFactor: 2,
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });
  const page = await context.newPage();
  const events = new EventCapture();
  events.attach(page);

  const log = (l: string) => console.log(`  · ${l}`);
  let report: Record<string, unknown> = { runId, version: VERSION };

  try {
    const reg = await registerAndPayThroughFunnel(context, page, {
      log,
      paywall: "paypal",
      subscription: "4week",
    });
    report.email = reg.email;

    const targetUrl = UPSELL_OVERRIDE_URL(VERSION);
    log(`navigate ${targetUrl}`);
    await page.goto(targetUrl, { waitUntil: "domcontentloaded" });
    await page.waitForLoadState("load", { timeout: 30_000 }).catch(() => {});
    await page.waitForTimeout(3_000);
    report.landingUrl = page.url();

    // Pre-click snapshot — fresh page, NO programmatic scroll.
    events.clear();
    const preClick = await snapshot(page);
    log(`pre-click: scrollY=${preClick.scrollY} buttonY=${preClick.buttonRect?.y} priceInViewport=${preClick.firstPrice?.inViewport} priceTopRel=${preClick.firstPrice?.topRel}`);
    await page.screenshot({ path: join(dir, "1-pre-click.png"), fullPage: false });
    report.preClick = preClick;

    // First click — UNASSISTED (no scroll, no helper).
    const click1 = await clickConfirmPayment(page);
    log(`click #1: ${click1.reason}`);
    report.click1 = click1;
    await page.waitForTimeout(2_500);

    const postClick1 = await snapshot(page);
    const events1 = events.list().slice();
    log(`post-click #1: scrollY=${postClick1.scrollY} (Δ=${postClick1.scrollY - preClick.scrollY}) priceInViewport=${postClick1.firstPrice?.inViewport} events=${events1.map((e) => e.name).join(",")}`);
    await page.screenshot({ path: join(dir, "2-post-click-1.png"), fullPage: false });
    report.postClick1 = {
      ...postClick1,
      scrollDelta: postClick1.scrollY - preClick.scrollY,
      eventsFired: events1.map((e) => ({ name: e.name, ts: e.ts })),
    };

    // Did purchase happen on first click? If yes, no need for second click.
    const purchaseOnFirst = events1.some((e) => e.name === "pr_webapp_upsell_purchase_click");
    report.purchaseOnFirstClick = purchaseOnFirst;

    if (!purchaseOnFirst) {
      // Second click — should now succeed because user has scrolled (or was scrolled).
      const beforeSecondClickEventCount = events.list().length;
      const click2 = await clickConfirmPayment(page);
      log(`click #2: ${click2.reason}`);
      report.click2 = click2;
      await page.waitForTimeout(3_000);
      const postClick2 = await snapshot(page);
      const events2 = events.list().slice(beforeSecondClickEventCount);
      log(`post-click #2: scrollY=${postClick2.scrollY} events=${events2.map((e) => e.name).join(",")}`);
      await page.screenshot({ path: join(dir, "3-post-click-2.png"), fullPage: false });
      report.postClick2 = {
        ...postClick2,
        eventsFired: events2.map((e) => ({ name: e.name, ts: e.ts })),
      };
    }

    report.verdict = "completed";
  } catch (err) {
    report.verdict = "error";
    report.error = (err as Error).message;
    console.error(`✗ probe failed: ${(err as Error).message}`);
    try {
      await page.screenshot({ path: join(dir, "failure.png"), fullPage: true });
    } catch {}
  } finally {
    writeFileSync(join(dir, "probe-report.json"), JSON.stringify(report, null, 2));
    console.log(`▶ done — report at ${dir}/probe-report.json`);
    await context.close();
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
