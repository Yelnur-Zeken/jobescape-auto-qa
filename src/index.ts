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
import type { PageDecision } from "./types.js";
import { EventCapture } from "./lib/events.js";
import { newRunDir, persistReport, summarize } from "./lib/report.js";

loadEnv();

type ScenarioName = "check_ui" | "check_works" | "check_already_purchased" | "check_decline";

interface CliArgs {
  version: UpsellVersion;
  variant: "standard" | "chase";
  scenario: ScenarioName;
  paywall: Paywall;
  subscription: Subscription;
  headed: boolean;
  decisions?: PageDecision[];
}

const VALID_PAYWALLS: Paywall[] = ["solidgate", "paypal", "primer"];
const VALID_SUBSCRIPTIONS: Subscription[] = ["1week", "4week", "12week"];

const VALID_DECISIONS: PageDecision[] = ["buy", "skip", "skip_chase_buy", "skip_chase_skip"];
const VALID_SCENARIOS: ScenarioName[] = [
  "check_ui",
  "check_works",
  "check_already_purchased",
  "check_decline",
];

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
  const version = (args.version ?? "u1.0.0") as UpsellVersion;
  if (!UPSELL_VERSIONS.includes(version)) {
    throw new Error(`Unknown --version "${version}". Allowed: ${UPSELL_VERSIONS.join(", ")}`);
  }
  const variant = (args.variant ?? "standard") as "standard" | "chase";
  if (variant !== "standard" && variant !== "chase") {
    throw new Error(`--variant must be "standard" or "chase"`);
  }
  const scenario = (args.scenario ?? "check_ui") as ScenarioName;
  if (!VALID_SCENARIOS.includes(scenario)) {
    throw new Error(`--scenario must be one of: ${VALID_SCENARIOS.join(", ")}`);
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
  let decisions: PageDecision[] | undefined;
  if (args.decisions) {
    decisions = args.decisions.split(",").map((s) => s.trim()) as PageDecision[];
    for (const d of decisions) {
      if (!VALID_DECISIONS.includes(d)) {
        throw new Error(`Invalid decision "${d}". Allowed: ${VALID_DECISIONS.join(", ")}`);
      }
    }
  }
  return { version, variant, scenario, paywall, subscription, headed, decisions };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const runId = `${Date.now()}-${randomBytes(2).toString("hex")}-${args.version}-${args.scenario}`;
  const artifactsDir = newRunDir(runId);

  console.log(`▶ run ${runId}`);
  console.log(`  version=${args.version} variant=${args.variant} scenario=${args.scenario} headed=${args.headed}`);
  console.log(`  artifacts=${artifactsDir}`);

  // Funnel error-pages out under default headless config — the navigator.webdriver
  // signal and the "HeadlessChrome" UA tip the marketing-funnel error guard.
  // We disable AutomationControlled and pin a normal Chrome UA + small humanising
  // overrides so the funnel treats us as a real browser.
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
  // Hide navigator.webdriver before any page script reads it.
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });
  const page = await context.newPage();

  const events = new EventCapture();
  events.attach(page);

  const log = (line: string) => console.log(`  · ${line}`);

  try {
    // For check_decline we register with the Solidgate "succeeds first /
    // declines on subsequent charges" test card so the upsell purchase
    // retry-charges the saved card and declines.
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

    const scenarioOpts = {
      artifactsDir,
      syntheticEmail: reg.email,
      variant: args.variant,
      events,
      version: args.version,
    };
    let report;
    switch (args.scenario) {
      case "check_ui":
        report = await runCheckUiScenario(page, args.version, scenarioOpts);
        break;
      case "check_works":
        report = await runCheckWorksScenario(page, args.version, { ...scenarioOpts, decisions: args.decisions });
        break;
      case "check_already_purchased":
        report = await runCheckAlreadyPurchasedScenario(page, args.version, scenarioOpts);
        break;
      case "check_decline":
        report = await runCheckDeclineScenario(page, args.version, scenarioOpts);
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
