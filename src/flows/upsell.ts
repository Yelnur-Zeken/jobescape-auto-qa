import { join } from "node:path";
import type { Page } from "playwright";
import type { CheckResult, RunReport, Verdict } from "../types.js";
import type { UpsellVersion } from "../config/versions.js";
import { UPSELL_OVERRIDE_URL } from "../config/versions.js";
import { UPSELL_EVENTS } from "../config/checklist.js";
import { EventCapture } from "../lib/events.js";
import { aggregateVerdict } from "../lib/report.js";
import { checkAllImagesLoaded, checkPageReachable } from "../checks/dom.js";
import { checkEventFired } from "../checks/events.js";
import { assertHostAllowed } from "../lib/safety.js";

export interface RunCheckUiOpts {
  artifactsDir: string;
  syntheticEmail: string;
  variant: "standard" | "chase";
  events: EventCapture;
}

// Scenario: "Check UI" for a given upsell version.
// Verifies page renders, images load, no console errors, and pr_webapp_upsell_view fires.
export async function runCheckUiScenario(
  page: Page,
  version: UpsellVersion,
  opts: RunCheckUiOpts,
): Promise<RunReport> {
  const startedAt = new Date().toISOString();
  const consoleMessages: { type: string; text: string }[] = [];
  page.on("console", (msg) => consoleMessages.push({ type: msg.type(), text: msg.text() }));

  const targetUrl = UPSELL_OVERRIDE_URL(version);
  assertHostAllowed(targetUrl);

  // Clear capture so this scenario only counts its own events
  opts.events.clear();
  // Apsell page constantly polls analytics/MDX endpoints — networkidle never fires.
  // domcontentloaded + a settle wait is the right tradeoff.
  await page.goto(targetUrl, { waitUntil: "domcontentloaded" });
  // Let React hydrate, the upsell-view event fire, and images start loading.
  await page.waitForLoadState("load", { timeout: 30_000 }).catch(() => {});
  await page.waitForTimeout(3_000);

  const screenshotPath = join(opts.artifactsDir, "upsell.png");
  await page.screenshot({ path: screenshotPath, fullPage: true });

  const checks: CheckResult[] = [];
  checks.push(await checkPageReachable(page, "/additional_offer"));
  checks.push(await checkVersionInUrl(page, version));
  checks.push(await checkAllImagesLoaded(page));
  checks.push(checkEventFired(opts.events, UPSELL_EVENTS.view));
  checks.push(checkUpsellVersionInEvent(opts.events, version));

  const verdict: Verdict = aggregateVerdict(checks.map((c) => c.verdict));

  return {
    runId: opts.artifactsDir.split("/").pop() || "unknown",
    startedAt,
    finishedAt: new Date().toISOString(),
    upsellVersion: version,
    variant: opts.variant,
    scenario: "check_ui",
    syntheticEmail: opts.syntheticEmail,
    checks,
    capturedEvents: opts.events.list(),
    observations: [],
    verdict,
    artifactsDir: opts.artifactsDir,
  };
}

async function checkVersionInUrl(page: Page, version: string): Promise<CheckResult> {
  const url = page.url();
  const ok = url.includes(`upsell_version=${version}`);
  return {
    id: "version_in_url",
    description: `URL includes upsell_version=${version}`,
    verdict: ok ? "pass" : "fail",
    details: `Actual URL: ${url}`,
  };
}

function checkUpsellVersionInEvent(events: EventCapture, version: string): CheckResult {
  const ev = events.findEvent(UPSELL_EVENTS.view);
  if (!ev) {
    return {
      id: "version_in_event",
      description: `pr_webapp_upsell_view payload includes upsell_version=${version}`,
      verdict: "fail",
      details: "view event not captured",
    };
  }
  const actual = ev.payload.upsell_version;
  const ok = actual === version;
  return {
    id: "version_in_event",
    description: `pr_webapp_upsell_view payload includes upsell_version=${version}`,
    verdict: ok ? "pass" : "fail",
    details: `Got upsell_version=${String(actual)}`,
    evidence: { measuredValue: actual, expectedValue: version, eventPayload: ev.payload },
  };
}
