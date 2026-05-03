// Authed recon: register a fresh user via existing funnel walker, then
// (1) navigate to a few onboarding versions and dump their first-screen UI,
// (2) navigate to manage-subscriptions and dump that flow's first screen.
// Goal: learn enough about post-auth surface to design qa-onboarding +
// qa-unsubflow flows. Saves screenshots + per-step JSON to reports/recon/authed.

import { writeFileSync, mkdirSync } from "node:fs";
import { chromium, Page } from "playwright";
import { registerAndPayThroughFunnel } from "../../src/flows/register.js";

const OUT = "reports/recon/authed";
mkdirSync(OUT, { recursive: true });

const ONBOARDING_VERSIONS = ["o1.0.0_claude", "o2.2.0", "o3.0.0"];
const UNSUB_URL = "https://stage.jobescape.me/my-profile/manage-subscriptions?from=settings&page=first";

interface Snapshot {
  label: string;
  url: string;
  finalUrl: string;
  title: string;
  headings: string[];
  buttons: string[];
  links: string[];
  inputs: { type: string; placeholder: string; name: string }[];
  bodyPreview: string;
  screenshot: string;
  consoleErrors: string[];
}

async function snapshot(page: Page, label: string, errors: string[]): Promise<Snapshot> {
  const url = page.url();
  const title = await page.title().catch(() => "");
  const headings = await page.evaluate(() =>
    Array.from(document.querySelectorAll("h1, h2, h3"))
      .map((h) => (h.textContent || "").trim())
      .filter(Boolean)
      .slice(0, 8),
  );
  const buttons = await page.evaluate(() =>
    Array.from(document.querySelectorAll("button"))
      .filter((b) => (b as HTMLElement).offsetParent !== null)
      .map((b) => (b.textContent || "").replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .slice(0, 30),
  );
  const links = await page.evaluate(() =>
    Array.from(document.querySelectorAll("a[href]"))
      .filter((a) => (a as HTMLElement).offsetParent !== null)
      .map((a) => `${(a.textContent || "").trim().slice(0, 40)}|${(a as HTMLAnchorElement).href}`)
      .filter(Boolean)
      .slice(0, 20),
  );
  const inputs = await page.evaluate(() =>
    Array.from(document.querySelectorAll("input"))
      .filter((i) => (i as HTMLElement).offsetParent !== null)
      .map((i) => ({ type: i.type, placeholder: i.placeholder || "", name: i.name || "" })),
  );
  const bodyPreview = (await page.evaluate(() => document.body?.innerText || ""))
    .slice(0, 800)
    .replace(/\s+/g, " ")
    .trim();
  const slug = label.replace(/[^a-z0-9]/gi, "_").toLowerCase();
  const screenshot = `${OUT}/${slug}.png`;
  await page.screenshot({ path: screenshot, fullPage: true });
  return {
    label,
    url,
    finalUrl: url,
    title,
    headings,
    buttons,
    links,
    inputs,
    bodyPreview,
    screenshot,
    consoleErrors: [...errors],
  };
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
  const errors: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text().slice(0, 200));
  });

  const snapshots: Snapshot[] = [];
  console.log("→ registering fresh user via funnel...");
  const reg = await registerAndPayThroughFunnel(context, page, {
    log: (s) => console.log(`    · ${s}`),
    paywall: "solidgate",
    subscription: "4week",
  });
  console.log(`✓ registered ${reg.email}, landed on ${reg.upsellLandingUrl}`);
  snapshots.push(await snapshot(page, "00_after_register_at_additional_offer", errors.splice(0)));

  // Probe each onboarding version's first screen.
  for (const v of ONBOARDING_VERSIONS) {
    const url = `https://stage.jobescape.me/onboarding?onboarding_version=${v}`;
    console.log(`→ ${url}`);
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
      await page.waitForTimeout(3500);
      snapshots.push(await snapshot(page, `onboarding_${v}_step0`, errors.splice(0)));
    } catch (err) {
      console.log(`  ✗ ${(err as Error).message.slice(0, 120)}`);
    }
  }

  // Probe unsub flow's first screen.
  console.log(`→ ${UNSUB_URL}`);
  try {
    await page.goto(UNSUB_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForTimeout(3500);
    snapshots.push(await snapshot(page, "unsub_step0", errors.splice(0)));
  } catch (err) {
    console.log(`  ✗ ${(err as Error).message.slice(0, 120)}`);
  }

  writeFileSync(`${OUT}/authed-snapshots.json`, JSON.stringify(snapshots, null, 2));
  console.log(`\n${snapshots.length} snapshots → ${OUT}/authed-snapshots.json`);
  await browser.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
