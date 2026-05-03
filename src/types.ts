export type Verdict = "pass" | "fail" | "ambiguous";

// What the QAer chose to do on a single upsell page. Maps to a sequence of
// clicks + expected events:
//   buy             — click buy → expect purchase events → success modal
//   skip            — click skip on a page with no chase variant (e.g. last
//                     page of u13.0.4 has no chase per xlsx); advance directly
//   skip_chase_buy  — click skip → chase modal Continue → buy on chase
//   skip_chase_skip — click skip → chase modal Continue → skip on chase
export type PageDecision = "buy" | "skip" | "skip_chase_buy" | "skip_chase_skip";

export interface CheckResult {
  id: string;
  description: string;
  verdict: Verdict;
  details?: string;
  evidence?: {
    screenshotPath?: string;
    eventPayload?: unknown;
    measuredValue?: unknown;
    expectedValue?: unknown;
  };
}

export interface CapturedEvent {
  name: string;
  ts: number;
  url: string;
  payload: Record<string, unknown>;
}

// One observation per upsell page the run lands on. Lets us reconstruct the
// path the user took (page 1 standard → page 1 chase → page 2 standard, etc.)
// and compare DOM-displayed prices against the corresponding event payload.
export interface PageObservation {
  index: number;             // 0-based index in the run's path
  url: string;
  upsellOrder: number | null;  // from pr_webapp_upsell_view payload
  chase: boolean | null;       // from pr_webapp_upsell_view payload
  upsellVersion: string | null;
  eventAmount: number | null;  // upsell_amount from view event
  domPrices: string[];         // every $-prefixed price-looking string found in body
  screenshotPath: string;
  decisionTaken?: string;      // "buy" | "skip" | etc — filled when next action runs
}

// Step in a generic walked flow (onboarding / unsub / feature). Captures
// structure of one screen and what action drove the transition. Distinct
// from PageObservation (which is upsell-specific with prices/events).
export interface WalkedStep {
  index: number;
  url: string;
  pageId?: string | null;        // funnel page_id query param when present
  quizPageId?: string | null;    // funnel quiz_page_id query param when present
  title: string;
  headings: string[];
  visibleButtons: string[];
  visibleLinks: string[];        // text|href pairs
  visibleInputs: { type: string; placeholder: string; name: string }[];
  bodyPreview: string;
  screenshotPath: string;
  decisionTaken: string;
  newConsoleErrors: string[];
  newNetworkErrors: string[];    // 4xx/5xx responses observed since last step
}

export interface RunReport {
  runId: string;
  startedAt: string;
  finishedAt: string;
  upsellVersion: string;
  variant: "standard" | "chase";
  scenario: string;
  syntheticEmail: string;
  checks: CheckResult[];
  capturedEvents: CapturedEvent[];
  observations: PageObservation[];
  verdict: Verdict;
  artifactsDir: string;
  // Optional generic-flow target identifier (onboarding version, unsub label,
  // feature spec slug). Distinct from upsellVersion which only makes sense
  // for upsell scenarios.
  target?: string;
  // Optional walked-step trace for non-upsell flows.
  walkedSteps?: WalkedStep[];
  // Optional free-form notes appended by a flow; surfaces in summary.
  notes?: string[];
}
