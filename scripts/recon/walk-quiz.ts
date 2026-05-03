// Walk through the quiz funnel step by step. Click the first available
// option / Continue at each step. Capture each step's URL, page_id,
// quiz_page_id, button options, key text, screenshot.
//
// Stops when:
//  - landing on the selling page (we know that surface from upsell flow)
//  - clicking nothing-clickable for 3 consecutive steps
//  - reaching MAX_STEPS

import { writeFileSync, mkdirSync } from "node:fs";
import { chromium, Page } from "playwright";

const OUT = "reports/recon/walk";
mkdirSync(OUT, { recursive: true });

const MAX_STEPS = 50;
const ENTRY = "https://funnels.jobescape.me/chat-v3/";

interface Step {
  index: number;
  url: string;
  pageId: string | null;
  quizPageId: string | null;
  quizVersion: string | null;
  title: string;
  headings: string[];
  buttons: string[];
  inputs: { type: string; placeholder: string; name: string }[];
  bodyPreview: string;
  screenshot: string;
  decisionTaken: string;
  consoleErrors: string[];
}

function paramOf(url: string, key: string): string | null {
  try {
    return new URL(url).searchParams.get(key);
  } catch {
    return null;
  }
}

async function snapshot(page: Page, index: number, prevConsoleErrors: string[]): Promise<Step> {
  const url = page.url();
  const title = await page.title().catch(() => "");
  const headings = await page.evaluate(() =>
    Array.from(document.querySelectorAll("h1, h2, h3"))
      .map((h) => (h.textContent || "").trim())
      .filter(Boolean)
      .slice(0, 6),
  );
  const buttons = await page.evaluate(() =>
    Array.from(document.querySelectorAll("button"))
      .filter((b) => (b as HTMLElement).offsetParent !== null)
      .map((b) => (b.textContent || "").replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .slice(0, 20),
  );
  const inputs = await page.evaluate(() =>
    Array.from(document.querySelectorAll("input"))
      .filter((i) => (i as HTMLElement).offsetParent !== null)
      .map((i) => ({ type: i.type, placeholder: i.placeholder || "", name: i.name || "" }))
      .slice(0, 10),
  );
  const bodyPreview = (await page.evaluate(() => document.body?.innerText || ""))
    .slice(0, 600)
    .replace(/\s+/g, " ")
    .trim();
  const screenshot = `${OUT}/step-${String(index).padStart(2, "0")}.png`;
  await page.screenshot({ path: screenshot, fullPage: false });
  return {
    index,
    url,
    pageId: paramOf(url, "page_id"),
    quizPageId: paramOf(url, "quiz_page_id"),
    quizVersion: paramOf(url, "quiz_version"),
    title,
    headings,
    buttons,
    inputs,
    bodyPreview,
    screenshot,
    decisionTaken: "",
    consoleErrors: [...prevConsoleErrors],
  };
}

async function pickAndAct(page: Page, step: Step): Promise<string> {
  // If there's an email input — fill it.
  const emailInput = step.inputs.find((i) => i.type === "email" || /email/i.test(i.placeholder));
  if (emailInput) {
    const ts = Date.now().toString(36);
    const email = `qaauto${ts}@gmail.com`;
    await page.fill(`input[type="email"], input[placeholder*="email" i]`, email);
    await page.waitForTimeout(300);
    const cont = step.buttons.find((b) => /^continue$/i.test(b));
    if (cont) {
      await clickByText(page, /^continue$/i);
      return `fill email=${email} → Continue`;
    }
  }
  // Name input
  const nameInput = step.inputs.find((i) => /name/i.test(i.placeholder) || i.name === "name");
  if (nameInput) {
    await page.fill(`input[name="name"], input[placeholder*="name" i]`, "QA Auto");
    await page.waitForTimeout(300);
    if (step.buttons.find((b) => /^continue$/i.test(b))) {
      await clickByText(page, /^continue$/i);
      return `fill name=QA Auto → Continue`;
    }
  }
  // Quiz options — prefer first non-Continue button (option), fall through to Continue.
  const optionButtons = step.buttons.filter(
    (b) => !/^(continue|see my plan|claim my discount|skip|back|next|try again)$/i.test(b) && b.length > 0 && b.length < 80,
  );
  if (optionButtons.length > 0) {
    const target = optionButtons[0]!;
    try {
      await clickByText(page, new RegExp(`^${escapeRx(target)}$`, "i"));
      await page.waitForTimeout(300);
      // Sometimes selecting an option doesn't auto-advance — also click Continue if present.
      if (step.buttons.find((b) => /^continue$/i.test(b))) {
        try { await clickByText(page, /^continue$/i, 3000); } catch {}
      }
      return `pick option "${target.slice(0, 40)}"`;
    } catch (err) {
      return `failed to click "${target.slice(0, 40)}": ${(err as Error).message.slice(0, 80)}`;
    }
  }
  // Continue / Next / See My Plan
  for (const rx of [/^continue$/i, /^next$/i, /see my plan/i, /claim my discount/i, /^get started$/i, /^start$/i]) {
    if (step.buttons.find((b) => rx.test(b))) {
      try {
        await clickByText(page, rx);
        return `click ${rx}`;
      } catch {}
    }
  }
  // Canvas? scratch
  const hasCanvas = await page.evaluate(() => !!document.querySelector("canvas"));
  if (hasCanvas) {
    return `(skipped canvas scratch — recon only)`;
  }
  return `(no obvious action)`;
}

function escapeRx(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function clickByText(page: Page, rx: RegExp, timeout = 8000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const ok = await page.evaluate(({ pattern, flags }) => {
      const re = new RegExp(pattern, flags);
      const btns = Array.from(document.querySelectorAll("button"))
        .filter((b) => (b as HTMLElement).offsetParent && re.test((b.textContent || "").trim()));
      if (!btns.length) return false;
      (btns[btns.length - 1] as HTMLButtonElement).click();
      return true;
    }, { pattern: rx.source, flags: rx.flags });
    if (ok) return;
    await page.waitForTimeout(200);
  }
  throw new Error(`no button match ${rx} in ${timeout}ms`);
}

async function main() {
  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-blink-features=AutomationControlled"],
  });
  const context = await browser.newContext({
    locale: "en-US",
    viewport: { width: 1280, height: 720 },
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });
  const page = await context.newPage();

  const consoleErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text().slice(0, 200));
  });

  await page.goto(ENTRY, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.waitForTimeout(2000);

  const steps: Step[] = [];
  let lastUrl = "";
  let stuckCount = 0;
  for (let i = 0; i < MAX_STEPS; i++) {
    const step = await snapshot(page, i, consoleErrors.splice(0));
    // Detect terminus: selling page (price tiles + GET MY PLAN) or paywall
    const onSelling =
      /get my plan/i.test(step.bodyPreview) && /per day/i.test(step.bodyPreview);
    if (onSelling) {
      step.decisionTaken = "(reached selling page — stop)";
      steps.push(step);
      break;
    }
    if (step.url === lastUrl) {
      stuckCount++;
      if (stuckCount >= 3) {
        step.decisionTaken = "(stuck — same URL 3 times — stop)";
        steps.push(step);
        break;
      }
    } else {
      stuckCount = 0;
      lastUrl = step.url;
    }
    const decision = await pickAndAct(page, step);
    step.decisionTaken = decision;
    steps.push(step);
    console.log(`step ${String(i).padStart(2, "0")} pid=${step.pageId} qpid=${step.quizPageId}  | ${step.headings[0] || step.title.slice(0, 30) || "?"} | btns=${step.buttons.length} → ${decision.slice(0, 60)}`);
    // Wait for next page
    try {
      await page.waitForLoadState("domcontentloaded", { timeout: 12_000 });
    } catch {}
    await page.waitForTimeout(1500);
  }
  writeFileSync(`${OUT}/walk.json`, JSON.stringify(steps, null, 2));
  console.log(`\n${steps.length} steps → ${OUT}/walk.json`);
  await browser.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
