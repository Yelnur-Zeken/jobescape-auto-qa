import type { BrowserContext, Page } from "playwright";
import { syntheticEmail } from "../lib/email.js";
import { assertHostAllowed } from "../lib/safety.js";
import { SELLING_PAGE_URL, type Paywall } from "../config/versions.js";
import { STRIPE_CARDS } from "../config/checklist.js";

export interface RegisterResult {
  email: string;
  password: string;
  upsellLandingUrl: string;
}

interface RegisterOptions {
  card?: string;
  expiry?: string;
  cvv?: string;
  email?: string;
  fullName?: string;
  password?: string;
  paywall?: Paywall;     // solidgate (default) | paypal | primer
  log?: (line: string) => void;
}

const DEFAULT_PASSWORD = "QaAuto!2030";
const DEFAULT_FULL_NAME = "QA Auto";

// Walks the funnel from selling page to upsell. Resolves once the page lands
// on /additional_offer with a freshly-paid synthetic user. Use the returned
// `upsellLandingUrl` to start your scenario, then navigate to
// `?upsell_version=<vX>` to override which variant is shown.
export async function registerAndPayThroughFunnel(
  context: BrowserContext,
  page: Page,
  opts: RegisterOptions = {},
): Promise<RegisterResult> {
  const log = opts.log ?? (() => {});
  const card = opts.card ?? STRIPE_CARDS.success;
  const expiry = opts.expiry ?? "12/30";
  const cvv = opts.cvv ?? "123";
  const email = opts.email ?? syntheticEmail();
  const fullName = opts.fullName ?? DEFAULT_FULL_NAME;
  const password = opts.password ?? DEFAULT_PASSWORD;

  const paywall: Paywall = opts.paywall ?? "solidgate";
  const sellingUrl = SELLING_PAGE_URL(paywall);
  assertHostAllowed(sellingUrl);

  log(`navigate ${sellingUrl}`);
  // The funnel pulls a lot of marketing assets — full "load" event can exceed 30s.
  // We rely on explicit selectors below to know when the page is interactive.
  await page.goto(sellingUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });

  // Step 1: email — wait for hydration before reading the DOM
  const emailSel = 'input[placeholder*="email" i], input[type="email"]';
  await page.waitForSelector(emailSel, { state: "visible", timeout: 60_000 });
  log(`fill email ${email}`);
  await fillReactInput(page, emailSel, email);
  await page.waitForTimeout(500);
  await clickVisibleButtonByText(page, /^continue$/i);

  // Step 2: name — funnel server-side commits state on each step; small pause
  // avoids racing the analytics POST that hands off to the next quiz_page_id.
  const nameSel = 'input[name="name"], input[placeholder*="name" i]';
  await page.waitForSelector(nameSel, { state: "visible", timeout: 30_000 });
  log(`fill name ${fullName}`);
  await fillReactInput(page, nameSel, fullName);
  await page.waitForTimeout(500);
  await clickVisibleButtonByText(page, /^continue$/i);

  // Step 3: "See My Plan"
  log("click See My Plan");
  await clickVisibleButtonByText(page, /see my plan/i, { timeout: 30_000 });
  await page.waitForTimeout(1_000);

  // Step 4: scratch the canvas via synthetic pointer events.
  // The transition from summary → scratch page can take 15-30s on a cold load
  // since the funnel pulls a lot of marketing/Lottie assets.
  log("wait for scratch page");
  await page.waitForSelector("canvas", { state: "visible", timeout: 60_000 });
  // Let the canvas finish painting its initial scratch overlay.
  await page.waitForTimeout(1_000);
  log("scratch canvas");
  // Inline arrow expression — keep this self-contained; tsx/SWC injects a __name
  // helper around named declarations that breaks when serialized into page ctx.
  await page.evaluate(() => {
    const canvas = document.querySelector("canvas");
    if (!canvas) throw new Error("no canvas");
    const rect = canvas.getBoundingClientRect();
    const points: Array<[string, number, number]> = [];
    points.push(["pointerdown", rect.left + 10, rect.top + 10]);
    for (let pass = 0; pass < 6; pass++) {
      const y = rect.top + (rect.height / 6) * (pass + 0.5);
      for (let i = 0; i <= 25; i++) {
        points.push(["pointermove", rect.left + (rect.width / 25) * i, y]);
      }
    }
    points.push(["pointerup", rect.left + rect.width - 10, rect.top + rect.height - 10]);
    for (const [type, x, y] of points) {
      const ev = new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerType: "mouse", isPrimary: true,
        clientX: x, clientY: y, buttons: type === "pointerup" ? 0 : 1,
      });
      canvas.dispatchEvent(ev);
      const me = new MouseEvent(
        type === "pointerdown" ? "mousedown" : type === "pointerup" ? "mouseup" : "mousemove",
        { bubbles: true, cancelable: true, clientX: x, clientY: y, buttons: type === "pointerup" ? 0 : 1 },
      );
      canvas.dispatchEvent(me);
    }
  });

  // Step 5: claim discount — use a REAL Playwright click (synthesises native
  // mouse events at the actual element coords), not a JS button.click(). Some
  // funnel server checks rely on the trusted-event flag.
  log("click Claim my discount");
  await page.getByRole("button", { name: /claim my discount/i }).click({ timeout: 30_000 });
  await page.waitForTimeout(2_000);

  // Step 6: selling page — main GET MY PLAN. Funnel intermittently shows a
  // "Small steps, big wins / Try again" recovery page after Claim. We poll the
  // page state in a single loop: bail out when the selling page text appears,
  // click Try again whenever the error page appears.
  log("wait for selling page");
  await waitForSellingPageWithRecovery(page, log, 120_000);
  log("click GET MY PLAN");
  // Multiple GET MY PLAN buttons exist (header + main + footer); pick the
  // largest visible one and dispatch a real click via Playwright.
  await clickLargestVisibleButtonReally(page, /^get my plan$/i, 30_000);

  // Step 7: Solidgate iframe — fill card and submit
  log("wait for Solidgate iframe");
  const iframeSelector = 'iframe[name="solid-payment-form-iframe"], iframe#solid-payment-form-iframe';
  // The iframe is preloaded at 0x0 then expanded after GET MY PLAN — first wait
  // for attachment, then for it to actually be sized for interaction.
  await page.waitForSelector(iframeSelector, { state: "attached", timeout: 30_000 });
  await page.waitForFunction(
    (sel) => {
      const f = document.querySelector(sel) as HTMLIFrameElement | null;
      if (!f) return false;
      const r = f.getBoundingClientRect();
      return r.width > 100 && r.height > 100;
    },
    iframeSelector,
    { timeout: 30_000 },
  );

  const solid = page.frameLocator(iframeSelector);
  log(`fill card ${card.slice(0, 4)}…${card.slice(-4)}`);
  await solid.getByRole("textbox", { name: /credit card number/i }).fill(card);
  await solid.getByRole("textbox", { name: /expiration date/i }).fill(expiry);
  await solid.getByRole("textbox", { name: /cvv/i }).fill(cvv);

  log("click Confirm payment");
  await solid.getByRole("button", { name: /confirm payment/i }).click();

  // Step 8: redirected to /auth/register on stage
  log("wait for /auth/register");
  await page.waitForURL(/stage\.jobescape\.me\/auth\/register/, { timeout: 60_000 });
  assertHostAllowed(page.url());

  // Step 9: complete registration form
  log("fill password + confirm + agree to terms + create account");
  await page.waitForSelector("#password", { timeout: 15_000 });
  await fillReactInput(page, "#password", password);
  await fillReactInput(page, "#confirmPassword", password);
  // Terms is rendered as <button id="terms"> wrapping a hidden checkbox
  await page.locator("#terms").click();
  await clickVisibleButtonByText(page, /create my account/i);

  // Step 10: redirected to /additional_offer
  log("wait for /additional_offer");
  await page.waitForURL(/\/additional_offer/, { timeout: 60_000 });
  assertHostAllowed(page.url());

  log(`registered ${email}, landed on ${page.url()}`);
  return { email, password, upsellLandingUrl: page.url() };
}

// Pick the visually-largest visible button matching `rx`, expose a stable
// data-testid on it, then click it via Playwright (real, trusted mouse event).
async function clickLargestVisibleButtonReally(page: Page, rx: RegExp, timeout: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const tagged = await page.evaluate((source) => {
      const re = new RegExp(source.pattern, source.flags);
      const btns = Array.from(document.querySelectorAll("button"))
        .filter((b) => (b as HTMLElement).offsetParent && re.test((b.textContent || "").trim()))
        .map((b) => ({ b, r: b.getBoundingClientRect() }))
        .sort((a, b) => b.r.width * b.r.height - a.r.width * a.r.height);
      if (!btns.length) return false;
      btns[0]!.b.setAttribute("data-qaauto", "target");
      return true;
    }, { pattern: rx.source, flags: rx.flags });
    if (tagged) {
      await page.locator('button[data-qaauto="target"]').first().click({ timeout: 10_000 });
      await page.evaluate(() =>
        document.querySelectorAll('[data-qaauto="target"]').forEach((el) => el.removeAttribute("data-qaauto")),
      );
      return;
    }
    await page.waitForTimeout(250);
  }
  throw new Error(`No visible button matching ${rx} after ${timeout}ms`);
}

// Combined poller: waits up to `timeoutMs` for the selling page text. If at
// any check the error-recovery page is visible, clicks Try again and keeps
// polling. The error page can appear after a delay following the previous
// click, so this beats two separate waits.
async function waitForSellingPageWithRecovery(
  page: Page,
  log: (s: string) => void,
  timeoutMs: number,
): Promise<void> {
  const start = Date.now();
  let recoveryAttempts = 0;
  while (Date.now() - start < timeoutMs) {
    const state = await page.evaluate(() => {
      const txt = document.body.innerText;
      const onSelling = /get my plan/i.test(txt) && /per day/i.test(txt);
      const onError =
        /Small steps, big wins/i.test(txt) || /didn['']t load as expected/i.test(txt);
      return { onSelling, onError };
    });
    if (state.onSelling) return;
    if (state.onError) {
      recoveryAttempts++;
      if (recoveryAttempts > 5) {
        throw new Error("Funnel error page persists after 5 Try-again clicks");
      }
      log(`error page detected (recovery ${recoveryAttempts}) — clicking Try again`);
      try {
        await page.getByRole("button", { name: /try again/i }).click({ timeout: 5_000 });
      } catch {
        // Button gone — keep polling; page may be transitioning.
      }
      await page.waitForTimeout(3_000);
      continue;
    }
    await page.waitForTimeout(750);
  }
  throw new Error(`Selling page did not appear within ${timeoutMs}ms`);
}

async function fillReactInput(page: Page, selector: string, value: string): Promise<void> {
  // React + controlled inputs require the native value setter to fire onChange.
  await page.evaluate(
    ({ sel, val }) => {
      const el = document.querySelector(sel) as HTMLInputElement | null;
      if (!el) throw new Error(`no element matches ${sel}`);
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set;
      setter?.call(el, "");
      el.dispatchEvent(new Event("input", { bubbles: true }));
      setter?.call(el, val);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    },
    { sel: selector, val: value },
  );
}

interface ClickOpts {
  timeout?: number;
}

async function clickVisibleButtonByText(page: Page, rx: RegExp, opts: ClickOpts = {}): Promise<void> {
  const timeout = opts.timeout ?? 15_000;
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const clicked = await page.evaluate((source) => {
      const re = new RegExp(source.pattern, source.flags);
      const btns = Array.from(document.querySelectorAll("button")).filter(
        (b) => (b as HTMLElement).offsetParent && re.test((b.textContent || "").trim()),
      );
      if (!btns.length) return false;
      (btns[btns.length - 1] as HTMLButtonElement).click();
      return true;
    }, { pattern: rx.source, flags: rx.flags });
    if (clicked) return;
    await page.waitForTimeout(250);
  }
  throw new Error(`No visible button matching ${rx} after ${timeout}ms`);
}

async function clickLargestVisibleButtonByText(page: Page, rx: RegExp, opts: ClickOpts = {}): Promise<void> {
  const timeout = opts.timeout ?? 15_000;
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const ok = await page.evaluate((source) => {
      const re = new RegExp(source.pattern, source.flags);
      const btns = Array.from(document.querySelectorAll("button"))
        .filter((b) => (b as HTMLElement).offsetParent && re.test((b.textContent || "").trim()))
        .map((b) => ({ b, r: b.getBoundingClientRect() }))
        .sort((a, b) => b.r.width * b.r.height - a.r.width * a.r.height);
      if (!btns.length) return false;
      btns[0]!.b.scrollIntoView({ behavior: "instant" as ScrollBehavior, block: "center" });
      (btns[0]!.b as HTMLButtonElement).click();
      return true;
    }, { pattern: rx.source, flags: rx.flags });
    if (ok) return;
    await page.waitForTimeout(250);
  }
  throw new Error(`No visible button matching ${rx} after ${timeout}ms`);
}

