export const UPSELL_EVENTS = {
  view: "pr_webapp_upsell_view",
  // Verified empirically 2026-04-30 on u15.1.3 (PayPal double_confirmation):
  // first buy click fires `pr_webapp_upsell_payment_intent_click`
  // (NOT `purchase_intent_click` as the original spec read).
  paymentIntent: "pr_webapp_upsell_payment_intent_click",
  purchaseClick: "pr_webapp_upsell_purchase_click",
  purchaseSuccess: "pr_webapp_upsell_successful_purchase",
  purchaseFail: "pr_webapp_upsell_unsuccessful_purchase",
  skipClick: "pr_webapp_upsell_skip_click",
} as const;

export type UpsellScenario =
  | "check_ui"
  | "check_success"
  | "check_decline"
  | "check_already_purchased"
  | "check_skip";

export type UpsellVariant = "standard" | "chase";

export const STRIPE_CARDS = {
  success: "4242424242424242",
  decline: "4123212486997559",
} as const;

// Default path per pages count when --decisions not supplied.
export const DEFAULT_BUY_ALL = (pages: number): import("../types.js").PageDecision[] =>
  Array.from({ length: pages }, () => "buy" as const);
