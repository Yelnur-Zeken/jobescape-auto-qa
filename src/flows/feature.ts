// Generic "QA whatever feature you describe" flow. Caller is authenticated.
//
// The qa-feature skill is the LLM-driven half of this — it interprets the
// user's free-form spec and decides which actions to take on the page.
// This flow's job is to:
//   1. Navigate to the user-supplied URL on stage
//   2. Surface a rich snapshot the skill can read: page structure, text,
//      console errors, network errors, screenshot
//   3. Optionally drive an "exploration walk" (similar to onboarding/unsub)
//      if the user just says "see what's there" without specific actions
//
// More precise feature tests (click X, verify Y) are orchestrated by the
// skill itself reading this report and instructing further runs (or the
// agent picking up the page context directly).

import type { Page } from "playwright";
import type { CheckResult, RunReport, Verdict, WalkedStep } from "../types.js";
import { aggregateVerdict } from "../lib/report.js";
import { assertHostAllowed } from "../lib/safety.js";
import { attachCounters, clickVisibleButtonByText, escapeRx, snapshotStep } from "../lib/walker.js";
import { EventCapture } from "../lib/events.js";
import { dismissActiveUpsell } from "../lib/upsell-bypass.js";

export type FeatureMode =
  | "snapshot"          // navigate + dump page state, no interaction
  | "explore_buttons"   // click first button per page, capture transitions
  | "explore_links";    // follow first link per page

export interface RunFeatureOpts {
  artifactsDir: string;
  syntheticEmail: string;
  events: EventCapture;
  variant: "standard" | "chase";
  featureUrl: string;
  featureSpec?: string;          // free-form description, dumped to report.notes
  mode?: FeatureMode;
  maxSteps?: number;
  // When true (default), dismiss the active upsell after registration so
  // navigations to main-app pages (/apps, /academy/*, /my-profile/*) work.
  bypassUpsell?: boolean;
}

const DEFAULT_MAX_STEPS = 10;

export async function runCheckFeatureScenario(
  page: Page,
  opts: RunFeatureOpts,
): Promise<RunReport> {
  const startedAt = new Date().toISOString();
  const counters = attachCounters(page);
  assertHostAllowed(opts.featureUrl);

  const mode: FeatureMode = opts.mode ?? "snapshot";
  const maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;
  const bypassUpsell = opts.bypassUpsell ?? true;

  const bypassNotes: string[] = [];
  if (bypassUpsell) {
    const log = (s: string) => bypassNotes.push(s);
    const result = await dismissActiveUpsell(page, log);
    bypassNotes.push(`bypass-upsell: dismissed=${result.dismissed} attempts=${result.attempts} finalUrl=${result.finalUrl} (${result.details})`);
  }

  await page.goto(opts.featureUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.waitForTimeout(3000);

  const steps: WalkedStep[] = [];
  steps.push(await snapshotStep({
    page,
    artifactsDir: opts.artifactsDir,
    index: 0,
    decisionTaken: `navigate ${opts.featureUrl}`,
    counters,
  }));

  if (mode !== "snapshot") {
    let lastUrl = page.url();
    for (let i = 1; i < maxSteps; i++) {
      const prevStep = steps[steps.length - 1]!;
      let decision = "(no obvious action)";
      try {
        if (mode === "explore_buttons" && prevStep.visibleButtons.length > 0) {
          const target = prevStep.visibleButtons[0]!;
          await clickVisibleButtonByText(page, new RegExp(`^${escapeRx(target)}$`, "i"));
          decision = `click button "${target.slice(0, 40)}"`;
        } else if (mode === "explore_links" && prevStep.visibleLinks.length > 0) {
          const linkText = prevStep.visibleLinks[0]!.split("|")[0]!;
          if (linkText) {
            await page.click(`a:has-text("${linkText.slice(0, 40)}")`, { timeout: 4000 });
            decision = `click link "${linkText}"`;
          }
        }
      } catch (err) {
        decision = `action failed: ${(err as Error).message.slice(0, 80)}`;
      }
      try {
        await page.waitForLoadState("domcontentloaded", { timeout: 8000 });
      } catch {}
      await page.waitForTimeout(1200);
      const next = await snapshotStep({
        page,
        artifactsDir: opts.artifactsDir,
        index: i,
        decisionTaken: decision,
        counters,
      });
      steps.push(next);
      if (next.url === lastUrl) break;
      lastUrl = next.url;
    }
  }

  // Checks: console + network errors, page reachable.
  const allConsoleErrors = steps.flatMap((s) => s.newConsoleErrors);
  const allNetworkErrors = steps.flatMap((s) => s.newNetworkErrors);
  const checks: CheckResult[] = [];
  checks.push({
    id: "page_loaded",
    description: `Initial page (${opts.featureUrl}) loaded successfully`,
    verdict: page.url() ? "pass" : "fail",
    details: `Final URL: ${page.url()}`,
  });
  checks.push({
    id: "no_4xx_5xx_responses",
    description: "No 4xx/5xx network responses during run",
    verdict: allNetworkErrors.length === 0 ? "pass" : "ambiguous",
    details: `${allNetworkErrors.length} network errors${allNetworkErrors.length ? `: ${allNetworkErrors.slice(0, 3).join(" | ")}` : ""}`,
  });
  checks.push({
    id: "no_console_error_flood",
    description: "Console errors not flooding the run",
    verdict: allConsoleErrors.length > 30 ? "ambiguous" : "pass",
    details: `${allConsoleErrors.length} console errors`,
  });

  const notes: string[] = [];
  if (opts.featureSpec) notes.push(`Feature spec from user: ${opts.featureSpec}`);
  notes.push(`Mode: ${mode}; steps walked: ${steps.length}`);
  notes.push(`Final URL: ${page.url()}`);
  if (bypassNotes.length) {
    notes.push(`Upsell-bypass: ${bypassNotes.join(" | ")}`);
  }
  if (allConsoleErrors.length) notes.push(`Console errors (first 5): ${allConsoleErrors.slice(0, 5).join(" | ")}`);
  if (allNetworkErrors.length) notes.push(`Network errors (first 5): ${allNetworkErrors.slice(0, 5).join(" | ")}`);

  const verdict: Verdict = aggregateVerdict(checks.map((c) => c.verdict));
  return {
    runId: opts.artifactsDir.split("/").pop() || "unknown",
    startedAt,
    finishedAt: new Date().toISOString(),
    upsellVersion: "n/a",
    target: `feature:${opts.featureUrl}`,
    variant: opts.variant,
    scenario: `check_feature[${mode}]`,
    syntheticEmail: opts.syntheticEmail,
    checks,
    capturedEvents: opts.events.list(),
    observations: [],
    walkedSteps: steps,
    notes,
    verdict,
    artifactsDir: opts.artifactsDir,
  };
}
