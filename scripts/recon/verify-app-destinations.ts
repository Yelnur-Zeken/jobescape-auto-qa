// Verifier: takes app-link URLs (extracted from a previous /apps snapshot
// report) and navigates to each one in headless Playwright. Records HTTP
// status, final URL, title, body preview, screenshot. JWT tokens embedded
// in the URL are honored — they stay valid for ~7 days, so reusing them
// avoids re-running the full register flow per app.
//
// Usage: npx tsx scripts/recon/verify-app-destinations.ts <reportDir>
//   Defaults to the most recent reports/*-check_feature dir.

import { writeFileSync, readFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Page } from "playwright";

interface InputReport {
  walkedSteps: Array<{
    visibleLinks: string[]; // each item: "label|href"
  }>;
}

interface VerifyResult {
  app: string;
  href: string;
  status: number | null;
  finalUrl: string;
  title: string;
  bodyPreview: string;
  screenshot: string;
  consoleErrors: string[];
  error?: string;
}

function findLatestFeatureReport(): string {
  const root = "reports";
  const dirs = readdirSync(root)
    .filter((d) => d.includes("-check_feature") && statSync(join(root, d)).isDirectory())
    .map((d) => ({ d, mtime: statSync(join(root, d)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  if (!dirs.length) throw new Error("no -check_feature reports under reports/");
  return join(root, dirs[0]!.d);
}

function isAppCardLink(label: string): boolean {
  // App-card labels start with the app name + description blob; we exclude
  // sidebar/header/footer links (Personal plan, Skills, Chat, Apps, etc.)
  // and tiny "Try" labels by requiring the label to be longer than the
  // sidebar items (heuristic: > 18 chars, contains a description fragment).
  if (label.length < 18) return false;
  const sidebarLabels = [
    "Personal plan",
    "Skills",
    "Chat",
    "Assistants",
    "Automation",
    "Apps",
  ];
  if (sidebarLabels.some((s) => label.startsWith(s) && label.length < 25)) return false;
  return true;
}

async function snapshot(
  page: Page,
  app: string,
  href: string,
  outDir: string,
): Promise<VerifyResult> {
  const consoleErrors: string[] = [];
  const handler = (msg: import("playwright").ConsoleMessage) => {
    if (msg.type() === "error") consoleErrors.push(msg.text().slice(0, 200));
  };
  page.on("console", handler);
  let status: number | null = null;
  let error: string | undefined;
  try {
    const resp = await page.goto(href, { waitUntil: "domcontentloaded", timeout: 30_000 });
    status = resp?.status() ?? null;
    await page.waitForTimeout(3000);
  } catch (err) {
    error = (err as Error).message.slice(0, 200);
  }
  page.off("console", handler);
  const finalUrl = page.url();
  const title = await page.title().catch(() => "");
  const bodyPreview = (await page.evaluate(() => document.body?.innerText || "").catch(() => ""))
    .slice(0, 400)
    .replace(/\s+/g, " ")
    .trim();
  const slug = app.replace(/[^a-z0-9]/gi, "_").toLowerCase().slice(0, 30);
  const screenshot = join(outDir, `${slug}.png`);
  try {
    await page.screenshot({ path: screenshot, fullPage: false });
  } catch {}
  return { app, href, status, finalUrl, title, bodyPreview, screenshot, consoleErrors, error };
}

async function main() {
  const reportDir = process.argv[2] ?? findLatestFeatureReport();
  console.log(`reading report from: ${reportDir}`);
  const report = JSON.parse(readFileSync(join(reportDir, "report.json"), "utf-8")) as InputReport;
  const links = report.walkedSteps[0]?.visibleLinks ?? [];

  // Extract app-card destinations (label has long descriptive text).
  const seen = new Set<string>();
  const appLinks: Array<{ app: string; href: string }> = [];
  for (const raw of links) {
    const sepIdx = raw.indexOf("|");
    if (sepIdx < 0) continue;
    const label = raw.slice(0, sepIdx);
    const href = raw.slice(sepIdx + 1);
    if (!isAppCardLink(label)) continue;
    // Strip query for de-dup key (cards appear twice — bare Try + full card)
    const key = label.split(/[A-Z]/)[0]!.trim() + "|" + href.split("?")[0]!;
    if (seen.has(key)) continue;
    seen.add(key);
    // Use first capitalized chunk as the app name.
    const appName = label.replace(/([A-Z])/g, " $1").trim().split(/\s+/).slice(0, 3).join(" ");
    appLinks.push({ app: appName.slice(0, 40), href });
  }

  console.log(`found ${appLinks.length} app-card destinations to verify`);
  for (const a of appLinks) console.log(`  · ${a.app.padEnd(28)} → ${a.href.split("?")[0]}`);

  const outDir = join(reportDir, "verify-destinations");
  mkdirSync(outDir, { recursive: true });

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

  const results: VerifyResult[] = [];
  for (const a of appLinks) {
    console.log(`\n→ ${a.app}: ${a.href.split("?")[0]}`);
    const r = await snapshot(page, a.app, a.href, outDir);
    results.push(r);
    console.log(`  status=${r.status} title="${r.title.slice(0, 50)}" finalHost=${(() => { try { return new URL(r.finalUrl).hostname; } catch { return "?"; } })()}`);
    console.log(`  body[:120]: ${r.bodyPreview.slice(0, 120)}`);
    if (r.error) console.log(`  ERROR: ${r.error}`);
  }
  writeFileSync(join(outDir, "results.json"), JSON.stringify(results, null, 2));
  console.log(`\n${results.length} results → ${outDir}/results.json`);
  await browser.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
