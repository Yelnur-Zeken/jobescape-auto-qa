// One-shot recon: probe possible onboarding/unsub URL patterns on stage,
// dump final URL + title + first-screen text + screenshot per probe.
// Run with: npx tsx scripts/recon/onboarding-probe.ts

import { writeFileSync, mkdirSync } from "node:fs";
import { chromium } from "playwright";

const OUT = "reports/recon";
mkdirSync(OUT, { recursive: true });

const PROBES = [
  // Funnel entrypoints — guess `chat-vN` is the funnel/onboarding version.
  "https://funnels.jobescape.me/chat-v1/email",
  "https://funnels.jobescape.me/chat-v2/email",
  "https://funnels.jobescape.me/chat-v3/email",
  "https://funnels.jobescape.me/chat-v4/email",
  "https://funnels.jobescape.me/chat-v5/email",
  "https://funnels.jobescape.me/",
  // Stage roots
  "https://stage.jobescape.me/",
  "https://stage.jobescape.me/onboarding",
  "https://stage.jobescape.me/auth/login",
  "https://stage.jobescape.me/profile/subscription",
  "https://stage.jobescape.me/profile/unsubscribe",
  "https://stage.jobescape.me/unsubscribe",
];

interface Result {
  url: string;
  status?: number;
  finalUrl: string;
  title: string;
  bodyPreview: string;
  screenshot: string;
  error?: string;
}

async function main() {
  const browser = await chromium.launch({
    headless: true,
    args: [
      "--disable-blink-features=AutomationControlled",
      "--disable-features=IsolateOrigins,site-per-process",
    ],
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

  const results: Result[] = [];
  for (const url of PROBES) {
    const slug = url.replace(/[^a-z0-9]/gi, "_").slice(0, 80);
    const screenshot = `${OUT}/${slug}.png`;
    try {
      const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForTimeout(2000);
      const finalUrl = page.url();
      const title = await page.title().catch(() => "");
      const bodyPreview = (
        await page.evaluate(() => document.body?.innerText?.slice(0, 400) ?? "")
      ).replace(/\s+/g, " ").trim();
      await page.screenshot({ path: screenshot, fullPage: false });
      results.push({
        url,
        status: resp?.status(),
        finalUrl,
        title,
        bodyPreview,
        screenshot,
      });
      console.log(`✓ ${url} → ${resp?.status()} → ${finalUrl}`);
      console.log(`  ${title}`);
      console.log(`  ${bodyPreview.slice(0, 120)}`);
    } catch (err) {
      const msg = (err as Error).message.slice(0, 200);
      results.push({ url, finalUrl: "", title: "", bodyPreview: "", screenshot, error: msg });
      console.log(`✗ ${url} — ${msg}`);
    }
  }
  writeFileSync(`${OUT}/probes.json`, JSON.stringify(results, null, 2));
  console.log(`\nresults → ${OUT}/probes.json`);
  await browser.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
