// Walks the unsub flow on stage.jobescape.me. Caller is authenticated.
//
// Entry URL (verified 2026-05-03 via authed-walk recon):
//   https://stage.jobescape.me/my-profile/manage-subscriptions?from=settings&page=first
// First-screen UI:
//   Headings: Manage subscription / Your subscription plan / Need a break?
//             Pause your plan / Stay in control with your renewal reminder
//   Buttons:  Pause subscription, Turn off auto-renewal
//
// The flow has two main entry decisions ("Pause subscription" vs "Turn off
// auto-renewal") and likely follow-up screens (page=second, page=third...).
// We support several decision strategies to QA different paths.

import type { Page } from "playwright";
import type { CheckResult, RunReport, Verdict, WalkedStep } from "../types.js";
import { aggregateVerdict } from "../lib/report.js";
import { assertHostAllowed } from "../lib/safety.js";
import {
  attachCounters,
  clickVisibleButtonByText,
  escapeRx,
  quizOptionButtons,
  snapshotStep,
} from "../lib/walker.js";
import { EventCapture } from "../lib/events.js";
import { dismissActiveUpsell } from "../lib/upsell-bypass.js";

export type UnsubStrategy =
  | "pause_first"     // click "Pause subscription", walk all follow-ups
  | "turn_off_first"  // click "Turn off auto-renewal", walk all follow-ups
  | "explore_buttons" // click first button on each screen until terminus
  | "pick_last";      // pick last option on multi-option screens (alt path)

export interface RunUnsubFlowOpts {
  artifactsDir: string;
  syntheticEmail: string;
  events: EventCapture;
  variant: "standard" | "chase";
  strategy?: UnsubStrategy;
  maxSteps?: number;
  // /my-profile/manage-subscriptions is whitelisted past upsell in current
  // testing. Set this to true if a future version requires the upsell to
  // be dismissed first. Off by default.
  bypassUpsell?: boolean;
}

const ENTRY_URL =
  "https://stage.jobescape.me/my-profile/manage-subscriptions?from=settings&page=first";
const DEFAULT_MAX_STEPS = 30;

export async function runCheckUnsubFlowScenario(
  page: Page,
  opts: RunUnsubFlowOpts,
): Promise<RunReport> {
  const startedAt = new Date().toISOString();
  const counters = attachCounters(page);
  assertHostAllowed(ENTRY_URL);

  const bypassNotes: string[] = [];
  if (opts.bypassUpsell) {
    const result = await dismissActiveUpsell(page, (s) => bypassNotes.push(s));
    bypassNotes.push(`bypass-upsell: dismissed=${result.dismissed} attempts=${result.attempts} (${result.details})`);
  }

  await page.goto(ENTRY_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.waitForTimeout(3000);

  const steps: WalkedStep[] = [];
  const strategy: UnsubStrategy = opts.strategy ?? "explore_buttons";
  const maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;

  let lastUrl = "";
  let stuckCount = 0;
  let terminusReason = "max_steps_reached";

  for (let i = 0; i < maxSteps; i++) {
    const step = await snapshotStep({
      page,
      artifactsDir: opts.artifactsDir,
      index: i,
      decisionTaken: "(pending)",
      counters,
    });
    // Detect terminus: redirected away from manage-subscriptions, or shown
    // "subscription cancelled / paused" confirmation.
    const offSubscriptions = !page.url().includes("manage-subscriptions");
    const confirmation = /your subscription (has been )?(cancelled|paused|turned off)/i.test(step.bodyPreview)
      || /you have (cancelled|paused|turned off)/i.test(step.bodyPreview)
      || /thank you/i.test(step.bodyPreview) && !i;
    if (offSubscriptions) {
      step.decisionTaken = `(redirected off manage-subscriptions to ${page.url()})`;
      steps.push(step);
      terminusReason = "redirected_away";
      break;
    }
    if (confirmation && i > 0) {
      step.decisionTaken = `(confirmation page reached)`;
      steps.push(step);
      terminusReason = "confirmation_reached";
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

    const decision = await pickAndAct(page, step, strategy, i);
    step.decisionTaken = decision;
    steps.push(step);

    try {
      await page.waitForLoadState("domcontentloaded", { timeout: 12_000 });
    } catch {}
    await page.waitForTimeout(1500);
  }

  // Build checks.
  const allConsoleErrors = steps.flatMap((s) => s.newConsoleErrors);
  const allNetworkErrors = steps.flatMap((s) => s.newNetworkErrors);
  const checks: CheckResult[] = [];
  checks.push({
    id: "reached_terminus",
    description: "Unsub walker reached a terminus (confirmation or redirect)",
    verdict:
      terminusReason === "confirmation_reached" || terminusReason === "redirected_away"
        ? "pass"
        : terminusReason === "stuck_no_progress"
          ? "fail"
          : "ambiguous",
    details: `Terminus: ${terminusReason}, steps walked: ${steps.length}`,
  });
  checks.push({
    id: "no_repeated_console_errors",
    description: "Console errors not flooding the run",
    verdict: allConsoleErrors.length > steps.length * 3 ? "ambiguous" : "pass",
    details: `${allConsoleErrors.length} console errors across ${steps.length} steps`,
  });
  checks.push({
    id: "no_4xx_5xx_responses",
    description: "No 4xx/5xx network errors during walk",
    verdict: allNetworkErrors.length === 0 ? "pass" : "ambiguous",
    details: `${allNetworkErrors.length} network errors${allNetworkErrors.length ? `: ${allNetworkErrors.slice(0, 3).join(" | ")}` : ""}`,
  });

  // Surface unique button labels across walk for the skill to interpret.
  const allButtons = Array.from(new Set(steps.flatMap((s) => s.visibleButtons)));
  const notes: string[] = [
    `Unique button labels across walk: ${JSON.stringify(allButtons)}`,
    `Strategy: ${strategy}`,
  ];
  if (bypassNotes.length) {
    notes.push(`Upsell-bypass: ${bypassNotes.join(" | ")}`);
  }

  const verdict: Verdict = aggregateVerdict(checks.map((c) => c.verdict));
  return {
    runId: opts.artifactsDir.split("/").pop() || "unknown",
    startedAt,
    finishedAt: new Date().toISOString(),
    upsellVersion: "n/a",
    target: `unsub:${strategy}`,
    variant: opts.variant,
    scenario: `check_unsubflow[${strategy}]`,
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

async function pickAndAct(
  page: Page,
  step: WalkedStep,
  strategy: UnsubStrategy,
  index: number,
): Promise<string> {
  // Step 0 dispatch: pick the entry button per strategy.
  if (index === 0) {
    if (strategy === "pause_first" && step.visibleButtons.find((b) => /pause/i.test(b))) {
      await clickVisibleButtonByText(page, /pause subscription/i);
      return `click "Pause subscription"`;
    }
    if (strategy === "turn_off_first" && step.visibleButtons.find((b) => /turn off/i.test(b))) {
      await clickVisibleButtonByText(page, /turn off (auto-?renewal|subscription)/i);
      return `click "Turn off auto-renewal"`;
    }
    // explore_buttons / pick_last fall through to generic click below.
  }

  // Multi-option screens (reasons-for-cancellation, etc.) — pick option and Continue.
  const options = quizOptionButtons(step.visibleButtons);
  if (options.length > 0) {
    const target = strategy === "pick_last" ? options[options.length - 1]! : options[0]!;
    try {
      await clickVisibleButtonByText(page, new RegExp(`^${escapeRx(target)}$`, "i"));
      await page.waitForTimeout(400);
      // Click Continue/Next if present after selection.
      for (const rx of [/^continue$/i, /^next$/i, /^submit$/i, /^confirm$/i]) {
        try {
          await clickVisibleButtonByText(page, rx, 2500);
          return `pick "${target.slice(0, 40)}" → ${rx}`;
        } catch {}
      }
      return `pick "${target.slice(0, 40)}"`;
    } catch (err) {
      return `failed option click "${target}": ${(err as Error).message.slice(0, 60)}`;
    }
  }

  // Forward navigation buttons.
  for (const rx of [/^continue$/i, /^next$/i, /^confirm$/i, /^submit$/i, /^cancel subscription$/i, /^pause subscription$/i, /^turn off/i, /^done$/i, /^got it$/i]) {
    if (step.visibleButtons.find((b) => rx.test(b))) {
      try {
        await clickVisibleButtonByText(page, rx);
        return `click ${rx}`;
      } catch {}
    }
  }

  // Fallback: any visible button at all.
  if (step.visibleButtons.length > 0) {
    const target = strategy === "pick_last"
      ? step.visibleButtons[step.visibleButtons.length - 1]!
      : step.visibleButtons[0]!;
    try {
      await clickVisibleButtonByText(page, new RegExp(`^${escapeRx(target)}$`, "i"));
      return `fallback click "${target.slice(0, 40)}"`;
    } catch (err) {
      return `failed fallback click "${target}": ${(err as Error).message.slice(0, 60)}`;
    }
  }
  return "(no clickable buttons)";
}
