import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunReport, Verdict } from "../types.js";

export function newRunDir(runId: string): string {
  const dir = join(process.cwd(), "reports", runId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function aggregateVerdict(verdicts: Verdict[]): Verdict {
  if (verdicts.includes("fail")) return "fail";
  if (verdicts.includes("ambiguous")) return "ambiguous";
  return "pass";
}

export function persistReport(report: RunReport): string {
  const file = join(report.artifactsDir, "report.json");
  writeFileSync(file, JSON.stringify(report, null, 2), "utf-8");
  return file;
}

export function summarize(report: RunReport): string {
  const lines: string[] = [];
  lines.push(`run ${report.runId}  verdict=${report.verdict}`);
  lines.push(`  upsell=${report.upsellVersion} variant=${report.variant} scenario=${report.scenario}`);
  lines.push(`  email=${report.syntheticEmail}`);
  lines.push(`  events captured: ${report.capturedEvents.map((e) => e.name).join(", ") || "(none)"}`);
  if (report.observations.length) {
    lines.push(`  observations:`);
    for (const o of report.observations) {
      const flags = `order=${o.upsellOrder ?? "?"} chase=${o.chase ?? "?"}`;
      const amt = o.eventAmount != null ? `$${o.eventAmount.toFixed(2)}` : "?";
      const dom = o.domPrices.length ? o.domPrices.slice(0, 8).join(",") : "(none)";
      const dec = o.decisionTaken ? ` decision=${o.decisionTaken}` : "";
      lines.push(`    p${o.index} ${flags} event=${amt} dom=[${dom}]${dec}`);
    }
  }
  for (const c of report.checks) {
    const mark = c.verdict === "pass" ? "✓" : c.verdict === "fail" ? "✗" : "?";
    lines.push(`  ${mark} ${c.description}${c.details ? ` — ${c.details}` : ""}`);
  }
  lines.push(`  artifacts: ${report.artifactsDir}`);
  return lines.join("\n");
}
