// Walks an onboarding version on stage.jobescape.me. Caller must already
// be authenticated (the upsell-style funnel walker handles that) when
// startMode='use-current-context'; for explicit fresh-user runs the index
// dispatch handles registration via registerAndPayThroughFunnel.
//
// Onboarding URL pattern (verified 2026-05-03 via authed-walk recon):
//   https://stage.jobescape.me/onboarding?onboarding_version=<v>
// Versions discovered:
//   o1.0.0_claude — "Welcome to certified Claude Master" / Start
//   o2.2.0        — "Hello! Before we dive in, let's personalize..." / Get started
//   o3.0.0        — same as o2.2.0 first screen, slightly different copy
// All three serve 403 console errors on first load (likely
// analytics/asset auth) — surface as observation, NOT auto-fail.
//
// Strategy: at each step, click the most "forward-moving" thing available:
//   1. If a primary action button exists (Start / Get started / Continue
//      / Next / Submit), click it.
//   2. Else if the step shows quiz-style option buttons, pick the first
//      option and then click any Continue/Next that appears.
//   3. Else stop.
//
// Configurable via opts.decisionStrategy:
//   'pick_first'   — default, clicks first option per step
//   'pick_index:N' — clicks Nth option per multi-option step (for variant runs)
//   'all_skip'     — only clicks Skip-labelled buttons (probe for
//                    no-skip-allowed bugs the user warned about)

import { join } from "node:path";
import type { Page } from "playwright";
import type { CheckResult, RunReport, Verdict, WalkedStep } from "../types.js";
import { aggregateVerdict } from "../lib/report.js";
import { assertHostAllowed } from "../lib/safety.js";
import {
  attachCounters,
  clickVisibleButtonByText,
  escapeRx,
  findFirstMatchingLabel,
  quizOptionButtons,
  snapshotStep,
} from "../lib/walker.js";
import { EventCapture } from "../lib/events.js";
import { dismissActiveUpsell } from "../lib/upsell-bypass.js";

export type OnboardingDecisionStrategy =
  | "pick_first"
  | "pick_last"
  | "all_skip"
  | "explore_first_5";

export interface RunOnboardingOpts {
  artifactsDir: string;
  syntheticEmail: string;
  events: EventCapture;
  variant: "standard" | "chase";
  onboardingVersion: string;
  decisionStrategy?: OnboardingDecisionStrategy;
  maxSteps?: number;
  // Stage middleware redirects fresh post-register users back to
  // /additional_offer for some target URLs. /onboarding is whitelisted in
  // current testing — but for newer versions or stricter middleware, set
  // this to true to dismiss the upsell first. Off by default.
  bypassUpsell?: boolean;
}

const DEFAULT_MAX_STEPS = 60;

export async function runCheckOnboardingScenario(
  page: Page,
  opts: RunOnboardingOpts,
): Promise<RunReport> {
  const startedAt = new Date().toISOString();
  const counters = attachCounters(page);
  const url = `https://stage.jobescape.me/onboarding?onboarding_version=${encodeURIComponent(opts.onboardingVersion)}`;
  assertHostAllowed(url);

  const bypassNotes: string[] = [];
  if (opts.bypassUpsell) {
    const result = await dismissActiveUpsell(page, (s) => bypassNotes.push(s));
    bypassNotes.push(`bypass-upsell: dismissed=${result.dismissed} attempts=${result.attempts} (${result.details})`);
  }

  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.waitForTimeout(3000);

  const steps: WalkedStep[] = [];
  const strategy: OnboardingDecisionStrategy = opts.decisionStrategy ?? "pick_first";
  const maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;

  let lastUrl = "";
  let stuckCount = 0;
  let terminusReason = "max_steps_reached";
  for (let i = 0; i < maxSteps; i++) {
    const step = await snapshotStep({ page, artifactsDir: opts.artifactsDir, index: i, decisionTaken: "(pending)", counters });
    // Detect terminus: redirected OFF /onboarding (e.g., to /works or /academy)
    if (!page.url().includes("/onboarding")) {
      step.decisionTaken = `(reached terminus — redirected to ${page.url()})`;
      steps.push(step);
      terminusReason = "redirected_off_onboarding";
      break;
    }
    if (step.url === lastUrl) {
      stuckCount++;
      if (stuckCount >= 3) {
        step.decisionTaken = "(stuck — same URL 3 times — stop)";
        steps.push(step);
        terminusReason = "stuck_no_progress";
        break;
      }
    } else {
      stuckCount = 0;
      lastUrl = step.url;
    }

    const decision = await pickAndAct(page, step, strategy);
    step.decisionTaken = decision;
    steps.push(step);

    try {
      await page.waitForLoadState("domcontentloaded", { timeout: 12_000 });
    } catch {
      // not all transitions navigate; ignore
    }
    await page.waitForTimeout(1500);
  }

  // Aggregate observations into checks.
  const allConsoleErrors = steps.flatMap((s) => s.newConsoleErrors);
  const allNetworkErrors = steps.flatMap((s) => s.newNetworkErrors);
  const checks: CheckResult[] = [];

  checks.push({
    id: "reached_terminus",
    description: `Onboarding walker reached a terminus (not stuck mid-flow)`,
    verdict: terminusReason === "stuck_no_progress" ? "fail" : terminusReason === "max_steps_reached" ? "ambiguous" : "pass",
    details: `Terminus: ${terminusReason}, steps walked: ${steps.length}`,
  });
  checks.push({
    id: "no_repeated_console_errors",
    description: "Console errors appearing on multiple steps (sign of broken page-level resource)",
    verdict: allConsoleErrors.length > steps.length * 2 ? "ambiguous" : "pass",
    details: `${allConsoleErrors.length} console errors across ${steps.length} steps`,
    evidence: { measuredValue: allConsoleErrors.slice(0, 5) },
  });
  checks.push({
    id: "no_4xx_5xx_responses",
    description: "No 4xx/5xx network responses observed during walk",
    verdict: allNetworkErrors.length === 0 ? "pass" : "ambiguous",
    details: `${allNetworkErrors.length} network errors`,
    evidence: { measuredValue: allNetworkErrors.slice(0, 5) },
  });

  // Skip-button presence note (the user flagged: some onboardings should NOT
  // allow skipping "test workflow" but might). We don't know the right set
  // declaratively, so just report which steps offered Skip as an observation.
  const stepsWithSkip = steps
    .filter((s) => s.visibleButtons.some((b) => /^skip$/i.test(b) || /^skip\b/i.test(b)))
    .map((s) => `step ${s.index} (${s.url.split("?")[0]})`);
  const notes: string[] = [];
  if (stepsWithSkip.length) {
    notes.push(`Skip-button observed on: ${stepsWithSkip.join(", ")}. Verify against spec which steps SHOULD/SHOULDN'T allow skip.`);
  }
  // List unique button labels seen across the walk — useful for the skill
  // to surface "all UI elements present in this onboarding".
  const allButtonLabels = Array.from(new Set(steps.flatMap((s) => s.visibleButtons)));
  notes.push(`Unique button labels across walk: ${JSON.stringify(allButtonLabels)}`);
  if (bypassNotes.length) {
    notes.push(`Upsell-bypass: ${bypassNotes.join(" | ")}`);
  }

  const verdict: Verdict = aggregateVerdict(checks.map((c) => c.verdict));
  const report: RunReport = {
    runId: opts.artifactsDir.split("/").pop() || "unknown",
    startedAt,
    finishedAt: new Date().toISOString(),
    upsellVersion: "n/a",
    target: opts.onboardingVersion,
    variant: opts.variant,
    scenario: `check_onboarding[${strategy}]`,
    syntheticEmail: opts.syntheticEmail,
    checks,
    capturedEvents: opts.events.list(),
    observations: [],
    walkedSteps: steps,
    notes,
    verdict,
    artifactsDir: opts.artifactsDir,
  };
  return report;
}

async function pickAndAct(
  page: Page,
  step: WalkedStep,
  strategy: OnboardingDecisionStrategy,
): Promise<string> {
  // Strategy: all_skip — only click Skip; if no Skip, stop.
  if (strategy === "all_skip") {
    const skip = step.visibleButtons.find((b) => /^skip$/i.test(b) || /^skip\b/i.test(b));
    if (skip) {
      try {
        await clickVisibleButtonByText(page, new RegExp(`^${escapeRx(skip)}$`, "i"));
        return `click Skip "${skip}"`;
      } catch (e) {
        return `failed Skip click: ${(e as Error).message.slice(0, 60)}`;
      }
    }
    return "(strategy=all_skip; no Skip button on this step — stop)";
  }

  // Fill any required input.
  const emailInput = step.visibleInputs.find(
    (i) => i.type === "email" || /email/i.test(i.placeholder),
  );
  if (emailInput) {
    const ts = Date.now().toString(36);
    await page.fill(`input[type="email"], input[placeholder*="email" i]`, `qaauto${ts}@gmail.com`);
    await page.waitForTimeout(300);
  }
  const textInput = step.visibleInputs.find(
    (i) => i.type === "text" && /name/i.test(i.placeholder),
  );
  if (textInput) {
    await page.fill(`input[name="name"], input[placeholder*="name" i]`, "QA Auto");
    await page.waitForTimeout(300);
  }

  // First, look for a primary action button (Start / Get started / Continue / Next / Submit).
  const primary = findFirstMatchingLabel(step.visibleButtons, [
    /^get started$/i,
    /^start$/i,
    /^continue$/i,
    /^next$/i,
    /^submit$/i,
    /^done$/i,
    /^let['']s go$/i,
    /^build my plan$/i,
  ]);

  // Then quiz options.
  const options = quizOptionButtons(step.visibleButtons);

  if (options.length > 0) {
    let target: string;
    if (strategy === "pick_last") target = options[options.length - 1]!;
    else target = options[0]!;
    try {
      await clickVisibleButtonByText(page, new RegExp(`^${escapeRx(target)}$`, "i"));
      await page.waitForTimeout(400);
      // Some option-screens require Continue after selection.
      if (primary) {
        try {
          await clickVisibleButtonByText(page, new RegExp(`^${escapeRx(primary.label)}$`, "i"), 3000);
        } catch {
          /* selection auto-advanced */
        }
      }
      return `pick option "${target.slice(0, 50)}"${primary ? ` → ${primary.label}` : ""}`;
    } catch (err) {
      return `failed option click "${target}": ${(err as Error).message.slice(0, 60)}`;
    }
  }

  if (primary) {
    try {
      await clickVisibleButtonByText(page, new RegExp(`^${escapeRx(primary.label)}$`, "i"));
      return `click ${primary.label}`;
    } catch (err) {
      return `failed primary click "${primary.label}": ${(err as Error).message.slice(0, 60)}`;
    }
  }

  return "(no obvious action — onboarding may have ended or has non-button UI)";
}
