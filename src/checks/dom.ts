import type { Page } from "playwright";
import type { CheckResult } from "../types.js";

export async function checkPageReachable(page: Page, expectedPathFragment: string): Promise<CheckResult> {
  const url = page.url();
  const ok = url.includes(expectedPathFragment);
  return {
    id: "page_reachable",
    description: `Page URL contains "${expectedPathFragment}"`,
    verdict: ok ? "pass" : "fail",
    details: `Actual URL: ${url}`,
    evidence: { measuredValue: url, expectedValue: expectedPathFragment },
  };
}

export async function checkAllImagesLoaded(page: Page): Promise<CheckResult> {
  const result = await page.evaluate(() => {
    const imgs = Array.from(document.images);
    const broken = imgs.filter((i) => !i.complete || i.naturalWidth === 0);
    return {
      total: imgs.length,
      broken: broken.length,
      brokenSrcs: broken.slice(0, 5).map((i) => i.src),
    };
  });
  return {
    id: "images_loaded",
    description: `All <img> elements loaded`,
    verdict: result.broken === 0 ? "pass" : "fail",
    details: `${result.total - result.broken}/${result.total} loaded${
      result.broken > 0 ? `; broken: ${result.brokenSrcs.join(", ")}` : ""
    }`,
    evidence: { measuredValue: result },
  };
}

export async function checkVisibleText(page: Page, expected: string): Promise<CheckResult> {
  const found = await page.locator(`text=${expected}`).first().isVisible().catch(() => false);
  return {
    id: `text_visible_${expected.slice(0, 24)}`,
    description: `Text "${expected}" visible on page`,
    verdict: found ? "pass" : "fail",
  };
}

export async function checkStickyAtScroll(page: Page, selector: string): Promise<CheckResult> {
  const result = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return { found: false };
    const cs = getComputedStyle(el);
    return {
      found: true,
      position: cs.position,
      isSticky: cs.position === "sticky" || cs.position === "fixed",
    };
  }, selector);
  if (!result.found) {
    return {
      id: "sticky_cta",
      description: `CTA "${selector}" is sticky`,
      verdict: "fail",
      details: "element not found",
    };
  }
  return {
    id: "sticky_cta",
    description: `CTA "${selector}" is sticky`,
    verdict: result.isSticky ? "pass" : "fail",
    details: `computed position: ${result.position}`,
  };
}

export async function checkNoConsoleErrors(messages: { type: string; text: string }[]): Promise<CheckResult> {
  const errors = messages.filter((m) => m.type === "error");
  return {
    id: "no_console_errors",
    description: "No console errors during run",
    verdict: errors.length === 0 ? "pass" : "fail",
    details: errors.length === 0 ? undefined : errors.slice(0, 3).map((e) => e.text).join(" | "),
    evidence: { measuredValue: errors.length },
  };
}
