export const UPSELL_VERSIONS = [
  "u1.0.0",
  "u13.0.0",
  "u13.0.3",
  "u13.0.4",
  "u15.1.3",
  "u15.4.0",
  "u15.4.1",
  "u15.4.2",
  "u15.4.3",
  "u15.4.5",
] as const;

export type UpsellVersion = (typeof UPSELL_VERSIONS)[number];

export type PurchaseMechanic = "one_click" | "double_confirmation" | "two_click" | "unknown";
export type Channel = "solidgate" | "paypal" | "primer";

export interface PriceTier {
  full: number;
  default: number;
  chase?: number;
}

export interface UpsellMeta {
  version: UpsellVersion;
  offer: string;
  mechanic: PurchaseMechanic;
  channels: Channel[];
  pages: 1 | 2;
  price: PriceTier;
  secondPagePrice?: PriceTier;
}

// Sourced from Upsells.xlsx (last synced 2026-04-30). Versions not in the
// spreadsheet are marked `unknown`; the runtime will best-effort discover
// mechanic by inspecting the page.
export const UPSELL_META: Record<UpsellVersion, UpsellMeta> = {
  "u1.0.0": {
    version: "u1.0.0",
    offer: "Prompts Library",
    mechanic: "one_click",
    channels: ["solidgate", "paypal", "primer"],
    pages: 1,
    price: { full: 99.99, default: 49.99, chase: 39.99 },
  },
  "u13.0.0": {
    version: "u13.0.0",
    offer: "The Unlimited AI Toolkit for 2026",
    mechanic: "one_click",
    channels: ["solidgate"],
    pages: 1,
    price: { full: 99.99, default: 49.99, chase: 39.99 },
  },
  "u13.0.3": {
    version: "u13.0.3",
    offer: "AI Toolkit + Prompts Library (2-page)",
    mechanic: "two_click",
    channels: ["solidgate", "primer"],
    pages: 2,
    price: { full: 19.99, default: 1.99 },
    secondPagePrice: { full: 19.99, default: 0.99 },
  },
  "u13.0.4": {
    version: "u13.0.4",
    offer: "AI Toolkit + Prompts Library (2-page)",
    mechanic: "two_click",
    channels: ["solidgate"],
    pages: 2,
    price: { full: 99.99, default: 49.99, chase: 39.99 },
    secondPagePrice: { full: 19.99, default: 1.99 },
  },
  // Versions below are not in xlsx (newer A/B tests) — best-effort defaults.
  // The runtime will discover the mechanic from page DOM and surface a warning.
  "u15.1.3": { version: "u15.1.3", offer: "TBD", mechanic: "unknown", channels: ["solidgate"], pages: 1, price: { full: 0, default: 0 } },
  "u15.4.0": { version: "u15.4.0", offer: "TBD", mechanic: "unknown", channels: ["solidgate"], pages: 1, price: { full: 0, default: 0 } },
  "u15.4.1": { version: "u15.4.1", offer: "TBD", mechanic: "unknown", channels: ["solidgate"], pages: 1, price: { full: 0, default: 0 } },
  "u15.4.2": { version: "u15.4.2", offer: "TBD", mechanic: "unknown", channels: ["solidgate"], pages: 1, price: { full: 0, default: 0 } },
  // u15.4.3 — A/B test version, 3 pages (per user spec, not in xlsx yet),
  // available on both Solidgate and Primer channels.
  "u15.4.3": { version: "u15.4.3", offer: "TBD (3-page A/B test)", mechanic: "one_click", channels: ["solidgate", "primer"], pages: 1, price: { full: 0, default: 0 } },
  "u15.4.5": { version: "u15.4.5", offer: "TBD", mechanic: "unknown", channels: ["solidgate"], pages: 1, price: { full: 0, default: 0 } },
};

export const UPSELL_OVERRIDE_URL = (version: UpsellVersion) =>
  `https://stage.jobescape.me/additional_offer?upsell_version=${version}`;

export const UPSELL_OVERRIDE_URL_DECLINE = (version: UpsellVersion) =>
  `https://stage.jobescape.me/additional_offer?upsell_version=${version}&paywall=solidgate`;

// Force a specific paywall channel through the funnel via the `?paywall=X`
// URL flag — without this, the funnel A/B-routes based on UA and deviceId
// and we get non-deterministic flows. Supported values:
//   solidgate — default, full automation
//   paypal    — needs sandbox login flow + double_confirmation walker
//   primer    — needs Primer-specific iframe handling
export type Paywall = "solidgate" | "paypal" | "primer";
export const SELLING_PAGE_URL = (paywall: Paywall = "solidgate") =>
  `https://funnels.jobescape.me/chat-v3/email?paywall=${paywall}`;
