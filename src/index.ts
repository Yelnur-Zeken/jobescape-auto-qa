import { randomBytes } from "node:crypto";
import { config as loadEnv } from "dotenv";
import { chromium } from "playwright";
import { UPSELL_VERSIONS, type Paywall, type UpsellVersion } from "./config/versions.js";
import { registerAndPayThroughFunnel, type Subscription } from "./flows/register.js";
import { runCheckUiScenario } from "./flows/upsell.js";
import {
  runCheckAlreadyPurchasedScenario,
  runCheckDeclineScenario,
  runCheckWorksScenario,
} from "./flows/works.js";
import { runCheckOnboardingScenario, type OnboardingDecisionStrategy } from "./flows/onboarding.js";
import { runCheckUnsubFlowScenario, type UnsubStrategy } from "./flows/unsubflow.js";
import { runCheckFeatureScenario, type FeatureMode } from "./flows/feature.js";
import type { PageDecision } from "./types.js";
import { EventCapture } from "./lib/events.js";
import { newRunDir, persistReport, summarize } from "./lib/report.js";

loadEnv();

type ScenarioName =
  | "check_ui"
  | "check_works"
  | "check_already_purchased"
  | "check_decline"
  | "check_onboarding"
  | "check_unsubflow"
  | "check_feature";

interface CliArgs {
  scenario: ScenarioName;
  // Upsell-only
  version?: UpsellVersion;
  variant: "standard" | "chase";
  paywall: Paywall;
  subscription: Subscription;
  decisions?: PageDecision[];
  // Onboarding-only
  onboardingVersion?: string;
  onboardingStrategy?: OnboardingDecisionStrategy;
  // Unsub-only
  unsubStrategy?: UnsubStrategy;
  // Feature-only
  featureUrl?: string;
  featureSpec?: string;
  featureMode?: FeatureMode;
  // Shared
  headed: boolean;
  maxSteps?: number;
  bypassUpsell?: boolean;
}

const VALID_PAYWALLS: Paywall[] = ["solidgate", "paypal", "primer"];
const VALID_SUBSCRIPTIONS: Subscription[] = ["1week", "4week", "12week"];
const VALID_DECISIONS: PageDecision[] = ["buy", "skip", "skip_chase_buy", "skip_chase_skip"];
const VALID_SCENARIOS: ScenarioName[] = [
  "check_ui",
  "check_works",
  "check_already_purchased",
  "check_decline",
  "check_onboarding",
  "check_unsubflow",
  "check_feature",
];
const UPSELL_SCENARIOS = new Set<ScenarioName>([
  "check_ui",
  "check_works",
  "check_already_purchased",
  "check_decline",
]);
const VALID_ONBOARDING_STRATEGIES: OnboardingDecisionStrategy[] = [
  "pick_first",
  "pick_last",
  "all_skip",
  "explore_first_5",
];
const VALID_UNSUB_STRATEGIES: UnsubStrategy[] = [
  "pause_first",
  "turn_off_first",
  "explore_buttons",
  "pick_last",
];
const VALID_FEATURE_MODES: FeatureMode[] = ["snapshot", "explore_buttons", "explore_links"];

function parseArgs(argv: string[]): CliArgs {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        args[a.slice(2)] = next;
        i++;
      } else {
        args[a.slice(2)] = "true";
      }
    }
  }

  const scenario = (args.scenario ?? "check_ui") as ScenarioName;
  if (!VALID_SCENARIOS.includes(scenario)) {
    throw new Error(`--scenario must be one of: ${VALID_SCENARIOS.join(", ")}`);
  }

  const variant = (args.variant ?? "standard") as "standard" | "chase";
  if (variant !== "standard" && variant !== "chase") {
    throw new Error(`--variant must be "standard" or "chase"`);
  }
  const headed = args.headed === "true" || process.env.HEADED === "1";
  const paywall = (args.paywall ?? "solidgate") as Paywall;
  if (!VALID_PAYWALLS.includes(paywall)) {
    throw new Error(`--paywall must be one of: ${VALID_PAYWALLS.join(", ")}`);
  }
  const subscription = (args.subscription ?? "4week") as Subscription;
  if (!VALID_SUBSCRIPTIONS.includes(subscription)) {
    throw new Error(`--subscription must be one of: ${VALID_SUBSCRIPTIONS.join(", ")}`);
  }

  // Upsell-scenario fields
  let version: UpsellVersion | undefined;
  let decisions: PageDecision[] | undefined;
  if (UPSELL_SCENARIOS.has(scenario)) {
    version = (args.version ?? "u1.0.0") as UpsellVersion;
    if (!UPSELL_VERSIONS.includes(version)) {
      throw new Error(`Unknown --version "${version}". Allowed: ${UPSELL_VERSIONS.join(", ")}`);
    }
    if (args.decisions) {
      decisions = args.decisions.split(",").map((s) => s.trim()) as PageDecision[];
      for (const d of decisions) {
        if (!VALID_DECISIONS.includes(d)) {
          throw new Error(`Invalid decision "${d}". Allowed: ${VALID_DECISIONS.join(", ")}`);
        }
      }
    }
  }

  // Onboarding fields
  let onboardingVersion: string | undefined;
  let onboardingStrategy: OnboardingDecisionStrategy | undefined;
  if (scenario === "check_onboarding") {
    onboardingVersion = args["onboarding-version"] ?? args.onboardingVersion;
    if (!onboardingVersion) {
      throw new Error(
        `--onboarding-version is required for scenario=check_onboarding (e.g. --onboarding-version o2.2.0)`,
      );
    }
    onboardingStrategy = (args["onboarding-strategy"] ?? args.onboardingStrategy ?? "pick_first") as OnboardingDecisionStrategy;
    if (!VALID_ONBOARDING_STRATEGIES.includes(onboardingStrategy)) {
      throw new Error(`--onboarding-strategy must be one of: ${VALID_ONBOARDING_STRATEGIES.join(", ")}`);
    }
  }

  // Unsub fields
  let unsubStrategy: UnsubStrategy | undefined;
  if (scenario === "check_unsubflow") {
    unsubStrategy = (args["unsub-strategy"] ?? args.unsubStrategy ?? "explore_buttons") as UnsubStrategy;
    if (!VALID_UNSUB_STRATEGIES.includes(unsubStrategy)) {
      throw new Error(`--unsub-strategy must be one of: ${VALID_UNSUB_STRATEGIES.join(", ")}`);
    }
  }

  // Optional upsell-bypass flag (used by feature/onboarding/unsub flows)
  const bypassUpsell = args["bypass-upsell"] === "true" || args.bypassUpsell === "true"
    ? true
    : args["bypass-upsell"] === "false" || args.bypassUpsell === "false"
      ? false
      : undefined;
  // For check_feature default is true (most main-app pages need it).
  // For check_onboarding/check_unsubflow default is false (whitelisted).

  // Feature fields
  let featureUrl: string | undefined;
  let featureSpec: string | undefined;
  let featureMode: FeatureMode | undefined;
  if (scenario === "check_feature") {
    featureUrl = args["feature-url"] ?? args.featureUrl;
    if (!featureUrl) {
      throw new Error(`--feature-url is required for scenario=check_feature`);
    }
    featureSpec = args["feature-spec"] ?? args.featureSpec;
    featureMode = (args["feature-mode"] ?? args.featureMode ?? "snapshot") as FeatureMode;
    if (!VALID_FEATURE_MODES.includes(featureMode)) {
      throw new Error(`--feature-mode must be one of: ${VALID_FEATURE_MODES.join(", ")}`);
    }
  }

  const maxSteps = args["max-steps"] ? Number(args["max-steps"]) : undefined;

  return {
    scenario,
    version,
    variant,
    paywall,
    subscription,
    decisions,
    onboardingVersion,
    onboardingStrategy,
    unsubStrategy,
    featureUrl,
    featureSpec,
    featureMode,
    headed,
    maxSteps,
    bypassUpsell,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const targetLabel =
    args.version ??
    args.onboardingVersion ??
    (args.featureUrl ? `feat-${new URL(args.featureUrl).pathname.replace(/[^a-z0-9]/gi, "_").slice(0, 40)}` : "unsub");
  const runId = `${Date.now()}-${randomBytes(2).toString("hex")}-${targetLabel}-${args.scenario}`;
  const artifactsDir = newRunDir(runId);

  console.log(`▶ run ${runId}`);
  console.log(`  scenario=${args.scenario} variant=${args.variant} headed=${args.headed}`);
  if (args.version) console.log(`  upsell=${args.version} paywall=${args.paywall} subscription=${args.subscription}`);
  if (args.onboardingVersion) console.log(`  onboarding=${args.onboardingVersion} strategy=${args.onboardingStrategy}`);
  if (args.unsubStrategy) console.log(`  unsub-strategy=${args.unsubStrategy}`);
  if (args.featureUrl) console.log(`  feature-url=${args.featureUrl} mode=${args.featureMode}`);
  if (args.featureSpec) console.log(`  feature-spec="${args.featureSpec}"`);
  console.log(`  artifacts=${artifactsDir}`);

  const browser = await chromium.launch({
    headless: !args.headed,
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
    deviceScaleFactor: 2,
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });
  const page = await context.newPage();

  const events = new EventCapture();
  events.attach(page);
  const log = (line: string) => console.log(`  · ${line}`);

  try {
    // All scenarios except an explicit no-auth feature dump need a registered
    // user. For now: every scenario registers via funnel; this matches user's
    // ask ("for unsub flow you can also create a new user every time, like
    // upsells") and keeps the path uniform. Onboarding could reuse a user but
    // freshness avoids state-pollution issues.
    const funnelCard =
      args.scenario === "check_decline"
        ? "4123212486997559"
        : "4242424242424242";
    const reg = await registerAndPayThroughFunnel(context, page, {
      log,
      card: funnelCard,
      paywall: args.paywall,
      subscription: args.subscription,
    });

    const baseOpts = {
      artifactsDir,
      syntheticEmail: reg.email,
      variant: args.variant,
      events,
    };

    let report;
    switch (args.scenario) {
      case "check_ui":
        report = await runCheckUiScenario(page, args.version!, baseOpts);
        break;
      case "check_works":
        report = await runCheckWorksScenario(page, args.version!, { ...baseOpts, decisions: args.decisions, version: args.version! });
        break;
      case "check_already_purchased":
        report = await runCheckAlreadyPurchasedScenario(page, args.version!, { ...baseOpts, version: args.version! });
        break;
      case "check_decline":
        report = await runCheckDeclineScenario(page, args.version!, { ...baseOpts, version: args.version! });
        break;
      case "check_onboarding":
        report = await runCheckOnboardingScenario(page, {
          ...baseOpts,
          onboardingVersion: args.onboardingVersion!,
          decisionStrategy: args.onboardingStrategy,
          maxSteps: args.maxSteps,
          bypassUpsell: args.bypassUpsell ?? false,
        });
        break;
      case "check_unsubflow":
        report = await runCheckUnsubFlowScenario(page, {
          ...baseOpts,
          strategy: args.unsubStrategy,
          maxSteps: args.maxSteps,
          bypassUpsell: args.bypassUpsell ?? false,
        });
        break;
      case "check_feature":
        report = await runCheckFeatureScenario(page, {
          ...baseOpts,
          featureUrl: args.featureUrl!,
          featureSpec: args.featureSpec,
          mode: args.featureMode,
          maxSteps: args.maxSteps,
          bypassUpsell: args.bypassUpsell ?? true,
        });
        break;
    }
    persistReport(report);
    console.log("");
    console.log(summarize(report));
    process.exitCode = report.verdict === "fail" ? 1 : 0;
  } catch (err) {
    console.error(`✗ run failed: ${(err as Error).message}`);
    process.exitCode = 2;
    try {
      await page.screenshot({ path: `${artifactsDir}/failure.png`, fullPage: true });
    } catch {}
  } finally {
    await context.close();
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});
