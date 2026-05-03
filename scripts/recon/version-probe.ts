// Probe quiz_version values to discover the version namespace.
// User mentioned o1.0.0_claude / o2.2.0 / o3.0.0 — try v* and o* variants.

import { writeFileSync, mkdirSync } from "node:fs";
import { chromium } from "playwright";

const OUT = "reports/recon/versions";
mkdirSync(OUT, { recursive: true });

const VERSIONS_TO_PROBE = [
  // What we already saw
  "v6.0.23",
  // Common minor variations
  "v6.0.0", "v6.0.1", "v5.0.0", "v4.0.0", "v3.0.0", "v2.0.0", "v1.0.0",
  // Alternative prefix from user's screenshot
  "o1.0.0", "o2.2.0", "o3.0.0", "o1.0.0_claude",
  // Different format guesses
  "v1", "v2", "v3", "v6",
];

interface Result {
  version: string;
  status: number;
  finalUrl: string;
  bodyPreview: string;
  isOnboarding: boolean;
  is404: boolean;
}

async function main() {
  const browser = await chromium.launch({ headless: true, args: ["--disable-blink-features=AutomationControlled"] });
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

  const results: Result[] = [];
  for (const v of VERSIONS_TO_PROBE) {
    const url = `https://funnels.jobescape.me/chat-v3/email?quiz_version=${v}`;
    try {
      const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
      await page.waitForTimeout(1500);
      const finalUrl = page.url();
      const bodyText = await page.evaluate(() => document.body?.innerText ?? "");
      const bodyPreview = bodyText.slice(0, 300).replace(/\s+/g, " ").trim();
      const is404 = /Error 404|page you['']re looking for/i.test(bodyText);
      const isOnboarding = /Enter your email|email/i.test(bodyText) && !is404;
      results.push({
        version: v,
        status: resp?.status() ?? 0,
        finalUrl,
        bodyPreview,
        isOnboarding,
        is404,
      });
      console.log(`${v.padEnd(18)} ${resp?.status()} ${is404 ? "404" : isOnboarding ? "OK " : "??? "} ${finalUrl.replace("https://funnels.jobescape.me/", "")}`);
    } catch (err) {
      results.push({ version: v, status: 0, finalUrl: "", bodyPreview: (err as Error).message.slice(0, 100), isOnboarding: false, is404: false });
      console.log(`${v.padEnd(18)} ERR ${(err as Error).message.slice(0, 80)}`);
    }
  }
  writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 2));
  console.log(`\n${results.filter((r) => r.isOnboarding).length}/${results.length} versions look like real onboardings`);
  await browser.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
