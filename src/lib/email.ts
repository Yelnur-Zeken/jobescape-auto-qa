import { randomBytes } from "node:crypto";

export function syntheticEmail(): string {
  const domain = process.env.QA_SYNTHETIC_EMAIL_DOMAIN || "gmail.com";
  const tag = randomBytes(4).toString("hex");
  return `qaauto${tag}@${domain}`;
}
