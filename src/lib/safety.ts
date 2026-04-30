const DEFAULT_ALLOWED = ["funnels.jobescape.me", "stage.jobescape.me"];

export function getAllowedHosts(): string[] {
  const fromEnv = process.env.QA_ALLOWED_HOSTS;
  if (!fromEnv) return DEFAULT_ALLOWED;
  return fromEnv.split(",").map((s) => s.trim()).filter(Boolean);
}

export function assertHostAllowed(url: string): void {
  const host = new URL(url).hostname;
  const allowed = getAllowedHosts();
  if (!allowed.includes(host)) {
    throw new Error(
      `Refusing to run against "${host}" — not in allowlist [${allowed.join(", ")}]. ` +
        `This guards against accidental production hits.`,
    );
  }
}
