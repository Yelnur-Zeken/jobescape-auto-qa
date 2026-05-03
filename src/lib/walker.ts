// Generic page walker for non-upsell flows. Captures a page's structure
// (headings, buttons, links, inputs, body preview, console + network errors
// observed since last step) and exposes helpers to drive the page through
// a button-click decision DAG. Used by onboarding, unsubflow, and feature
// flows; upsell flows have their own bespoke walker that knows about
// chase modals + price observation.

import { join } from "node:path";
import type { Page } from "playwright";
import type { WalkedStep } from "../types.js";

export interface WalkerCounters {
  consoleErrors: string[];
  networkErrors: string[];
}

export function attachCounters(page: Page): WalkerCounters {
  const counters: WalkerCounters = { consoleErrors: [], networkErrors: [] };
  page.on("console", (msg) => {
    if (msg.type() === "error") counters.consoleErrors.push(msg.text().slice(0, 240));
  });
  page.on("response", async (resp) => {
    const status = resp.status();
    if (status >= 400) {
      const url = resp.url();
      // ignore the visited document responses (they're tracked elsewhere if relevant)
      counters.networkErrors.push(`${status} ${url.slice(0, 240)}`);
    }
  });
  return counters;
}

function paramOf(url: string, key: string): string | null {
  try {
    return new URL(url).searchParams.get(key);
  } catch {
    return null;
  }
}

export interface SnapshotInput {
  page: Page;
  artifactsDir: string;
  index: number;
  decisionTaken: string;
  counters: WalkerCounters;
  drainCounters?: boolean;
}

export async function snapshotStep(input: SnapshotInput): Promise<WalkedStep> {
  const { page, artifactsDir, index, decisionTaken, counters } = input;
  const url = page.url();
  const title = await page.title().catch(() => "");
  const headings = await page.evaluate(() =>
    Array.from(document.querySelectorAll("h1, h2, h3"))
      .map((h) => (h.textContent || "").trim())
      .filter(Boolean)
      .slice(0, 8),
  );
  const visibleButtons = await page.evaluate(() =>
    Array.from(document.querySelectorAll("button"))
      .filter((b) => (b as HTMLElement).offsetParent !== null)
      .map((b) => (b.textContent || "").replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .slice(0, 30),
  );
  const visibleLinks = await page.evaluate(() =>
    Array.from(document.querySelectorAll("a[href]"))
      .filter((a) => (a as HTMLElement).offsetParent !== null)
      .map(
        (a) =>
          `${(a.textContent || "").trim().slice(0, 40)}|${(a as HTMLAnchorElement).href}`,
      )
      .slice(0, 30),
  );
  const visibleInputs = await page.evaluate(() =>
    Array.from(document.querySelectorAll("input,textarea"))
      .filter((i) => (i as HTMLElement).offsetParent !== null)
      .map((i) => ({
        type: (i as HTMLInputElement).type || i.tagName.toLowerCase(),
        placeholder: (i as HTMLInputElement).placeholder || "",
        name: (i as HTMLInputElement).name || "",
      })),
  );
  const bodyPreview = (await page.evaluate(() => document.body?.innerText || ""))
    .slice(0, 800)
    .replace(/\s+/g, " ")
    .trim();

  const screenshotPath = join(artifactsDir, `step-${String(index).padStart(2, "0")}.png`);
  await page.screenshot({ path: screenshotPath, fullPage: true });

  const newConsoleErrors = [...counters.consoleErrors];
  const newNetworkErrors = [...counters.networkErrors];
  if (input.drainCounters !== false) {
    counters.consoleErrors.length = 0;
    counters.networkErrors.length = 0;
  }

  return {
    index,
    url,
    pageId: paramOf(url, "page_id"),
    quizPageId: paramOf(url, "quiz_page_id"),
    title,
    headings,
    visibleButtons,
    visibleLinks,
    visibleInputs,
    bodyPreview,
    screenshotPath,
    decisionTaken,
    newConsoleErrors,
    newNetworkErrors,
  };
}

export function escapeRx(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Click the visually-last visible button matching `rx`. Returns true if
// clicked; throws if not found within `timeout`.
export async function clickVisibleButtonByText(
  page: Page,
  rx: RegExp,
  timeoutMs = 8000,
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ok = await page.evaluate(
      ({ pattern, flags }) => {
        const re = new RegExp(pattern, flags);
        const btns = Array.from(document.querySelectorAll("button")).filter(
          (b) => (b as HTMLElement).offsetParent && re.test((b.textContent || "").trim()),
        );
        if (!btns.length) return false;
        (btns[btns.length - 1] as HTMLButtonElement).click();
        return true;
      },
      { pattern: rx.source, flags: rx.flags },
    );
    if (ok) return true;
    await page.waitForTimeout(200);
  }
  throw new Error(`no visible button match ${rx} within ${timeoutMs}ms`);
}

// Try several patterns in order; return the first one that matches a
// visible button label. Used by walker to pick "Continue" vs "Get started"
// vs "Start" depending on which the page exposes.
export function findFirstMatchingLabel(
  buttons: string[],
  patterns: RegExp[],
): { label: string; pattern: RegExp } | null {
  for (const rx of patterns) {
    const match = buttons.find((b) => rx.test(b));
    if (match) return { label: match, pattern: rx };
  }
  return null;
}

// Return labels of buttons that are NOT navigation/utility — i.e., quiz
// option buttons. Filters out Continue/Next/Back/Skip/etc.
export function quizOptionButtons(buttons: string[]): string[] {
  const navRx =
    /^(continue|next|back|skip|previous|prev|got it|see my plan|claim my discount|try again|start|get started|close|done|got\s*it!?)$/i;
  return buttons.filter((b) => !navRx.test(b) && b.length > 0 && b.length < 120);
}
