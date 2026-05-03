// Shared helper: after registration, the user lands on /additional_offer
// (the upsell page). Stage middleware redirects them back there for ANY
// subsequent navigation until the upsell is dismissed. Onboarding and
// manage-subscriptions are whitelisted exceptions — main-app pages
// (/apps, /works, /academy/*, /my-profile/*) are NOT.
//
// This helper dismisses the upsell by clicking skip-style buttons until
// the user's current URL no longer contains /additional_offer. Multi-page
// upsells are handled — we loop up to MAX_PAGES + safety budget.
//
// Timing notes:
//   /additional_offer?source=register is an INTERMEDIATE redirect target
//   that auto-navigates (via client JS) to the actual upsell page with
//   ?upsell_version=<v>. We wait for the URL to settle before clicking.

import type { Page } from "playwright";

const SKIP_RX =
  /^(skip|no thanks|maybe later|i don'?t want|no,? ?i\b|continue without|not now)/i;
const MAX_DISMISS_ATTEMPTS = 12;
const PER_ATTEMPT_BUDGET_MS = 12_000;

export interface BypassResult {
  dismissed: boolean;
  attempts: number;
  finalUrl: string;
  details: string;
}

export async function dismissActiveUpsell(
  page: Page,
  log: (s: string) => void,
): Promise<BypassResult> {
  // Step 0: wait for the post-register URL to settle. /additional_offer?source=register
  // auto-redirects to the actual upsell ?upsell_version=… page.
  await waitForUpsellStable(page, 8000);
  log(`bypass-upsell start: url=${page.url().slice(0, 100)}`);

  let attempts = 0;
  while (attempts < MAX_DISMISS_ATTEMPTS) {
    const url = page.url();
    if (!url.includes("/additional_offer")) {
      return {
        dismissed: true,
        attempts,
        finalUrl: url,
        details: attempts === 0 ? "user already past upsell" : `dismissed in ${attempts} click(s)`,
      };
    }
    attempts++;
    log(`attempt ${attempts}: url=${url.slice(0, 80)}`);

    // Per-attempt: poll for a clickable skip-style element up to budget.
    const before = url;
    const clickedLabel = await pollAndClickSkip(page, PER_ATTEMPT_BUDGET_MS);
    if (!clickedLabel) {
      log(`  no skip found within ${PER_ATTEMPT_BUDGET_MS}ms`);
      return {
        dismissed: false,
        attempts,
        finalUrl: page.url(),
        details: `no skip/dismiss button visible after ${attempts} attempt(s)`,
      };
    }
    log(`  clicked: "${clickedLabel.slice(0, 40)}"`);
    // Wait for URL to change OR for the next upsell-page state.
    await waitForUrlChange(page, before, 8000);
    await page.waitForTimeout(1500);
  }
  return {
    dismissed: !page.url().includes("/additional_offer"),
    attempts,
    finalUrl: page.url(),
    details: `exhausted ${MAX_DISMISS_ATTEMPTS} dismiss attempts`,
  };
}

// Wait until the URL no longer contains ?source=register and (a) leaves
// /additional_offer entirely, OR (b) gains ?upsell_version=…. Bails after
// timeoutMs.
async function waitForUpsellStable(page: Page, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const url = page.url();
    if (!url.includes("/additional_offer")) return;
    if (url.includes("upsell_version=")) return;
    await page.waitForTimeout(500);
  }
}

async function waitForUrlChange(page: Page, before: string, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (page.url() !== before) return;
    await page.waitForTimeout(250);
  }
}

// Poll the page for a visible skip-style button up to budgetMs. Click the
// first match. Returns the clicked label or null.
async function pollAndClickSkip(page: Page, budgetMs: number): Promise<string | null> {
  const start = Date.now();
  while (Date.now() - start < budgetMs) {
    const result = await page.evaluate(
      ({ pattern, flags }) => {
        const re = new RegExp(pattern, flags);
        const candidates = Array.from(
          document.querySelectorAll('button, [role="button"], a, span'),
        ) as HTMLElement[];
        const matched = candidates.filter(
          (el) => el.offsetParent && re.test((el.textContent || "").trim()),
        );
        if (!matched.length) {
          // Fallback: × / ✕ / aria-close icons (not text-matched but acts as dismiss).
          const closeIcon = candidates.find(
            (el) =>
              el.offsetParent &&
              (/^[×✕✖xX]$/.test((el.textContent || "").trim()) ||
                /close|dismiss/i.test(el.getAttribute("aria-label") || "")),
          );
          if (!closeIcon) return null;
          closeIcon.setAttribute("data-qaauto-bypass", "1");
          return (closeIcon.textContent || "close").trim().slice(0, 40);
        }
        matched[0]!.setAttribute("data-qaauto-bypass", "1");
        return (matched[0]!.textContent || "").trim().slice(0, 40);
      },
      { pattern: SKIP_RX.source, flags: SKIP_RX.flags },
    );
    if (result) {
      try {
        await page.locator('[data-qaauto-bypass="1"]').first().click({ timeout: 4000 });
        await page.evaluate(() =>
          document
            .querySelectorAll("[data-qaauto-bypass]")
            .forEach((el) => el.removeAttribute("data-qaauto-bypass")),
        );
        return result;
      } catch {
        // click failed; clear flag and keep polling
        await page.evaluate(() =>
          document
            .querySelectorAll("[data-qaauto-bypass]")
            .forEach((el) => el.removeAttribute("data-qaauto-bypass")),
        );
      }
    }
    await page.waitForTimeout(400);
  }
  return null;
}
