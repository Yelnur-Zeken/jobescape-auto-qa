import { readFileSync } from "node:fs";
import type { CheckResult } from "../types.js";

export interface VisionCheckSpec {
  id: string;
  description: string;
  question: string;
}

export async function visionCheck(
  screenshotPath: string,
  spec: VisionCheckSpec,
): Promise<CheckResult> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return {
      id: spec.id,
      description: spec.description,
      verdict: "ambiguous",
      details: "Vision check skipped: ANTHROPIC_API_KEY not set",
      evidence: { screenshotPath },
    };
  }

  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const client = new Anthropic({ apiKey });
  const imageData = readFileSync(screenshotPath).toString("base64");

  const response = await client.messages.create({
    model: "claude-sonnet-4-6",
    max_tokens: 512,
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: imageData } },
          {
            type: "text",
            text:
              `You are a QA visual inspector. Answer ONLY in strict JSON: {"verdict":"pass"|"fail"|"ambiguous","reason":"..."}.\n` +
              `Question: ${spec.question}`,
          },
        ],
      },
    ],
  });

  const text = response.content
    .filter((b) => b.type === "text")
    .map((b) => (b as { type: "text"; text: string }).text)
    .join("");

  const match = text.match(/\{[\s\S]*\}/);
  if (!match) {
    return {
      id: spec.id,
      description: spec.description,
      verdict: "ambiguous",
      details: `Vision response unparseable: ${text.slice(0, 200)}`,
      evidence: { screenshotPath },
    };
  }
  try {
    const parsed = JSON.parse(match[0]) as { verdict: string; reason?: string };
    const verdict = (["pass", "fail", "ambiguous"].includes(parsed.verdict)
      ? parsed.verdict
      : "ambiguous") as CheckResult["verdict"];
    return {
      id: spec.id,
      description: spec.description,
      verdict,
      details: parsed.reason,
      evidence: { screenshotPath },
    };
  } catch {
    return {
      id: spec.id,
      description: spec.description,
      verdict: "ambiguous",
      details: `Vision response unparseable JSON: ${match[0].slice(0, 200)}`,
      evidence: { screenshotPath },
    };
  }
}
