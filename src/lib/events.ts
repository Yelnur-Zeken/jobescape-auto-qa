import type { Page, Request } from "playwright";
import type { CapturedEvent } from "../types.js";

// Discovered during reconnaissance (2026-04-29):
// - Funnel side: POST https://funnels.jobescape.me/api/analytics?eventName=<name>
//   body: { eventName, eventProps, pathname }                 [single event]
// - Apsell side: POST https://stage.jobescape.me/<page-path>
//   body: [{ eventName, eventProps, deviceId, userId, query }] [array of events]
// Both can arrive on the same Page session — we match on URL hints OR body shape.
const ANALYTICS_PATH_HINTS = ["/api/analytics", "/api/events", "/api/track"];
const APSELL_PATH_HINTS = ["/additional_offer", "/auth/register", "/auth/login"];

function looksLikeAnalytics(url: string): boolean {
  const lower = url.toLowerCase();
  if (ANALYTICS_PATH_HINTS.some((h) => lower.includes(h))) return true;
  // Apsell-side analytics POST to the page path itself; allow if URL contains an apsell hint.
  if (APSELL_PATH_HINTS.some((h) => lower.includes(h))) return true;
  return false;
}

function tryParseJson(s: string | null): unknown {
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function extractEventName(payload: unknown): { name: string; props: Record<string, unknown> } | null {
  if (!payload || typeof payload !== "object") return null;
  const obj = payload as Record<string, unknown>;
  const name = obj.eventName ?? obj.event_name ?? obj.event ?? obj.name ?? obj.type;
  if (typeof name !== "string") return null;
  const props =
    (obj.eventProps as Record<string, unknown> | undefined) ??
    (obj.event_properties as Record<string, unknown> | undefined) ??
    (obj.properties as Record<string, unknown> | undefined) ??
    obj;
  return { name, props };
}

function extractEventNameFromUrl(url: string): string | null {
  try {
    const u = new URL(url);
    return u.searchParams.get("eventName");
  } catch {
    return null;
  }
}

export class EventCapture {
  private events: CapturedEvent[] = [];
  private rawRequests: { url: string; body: string | null; ts: number }[] = [];

  attach(page: Page): void {
    page.on("request", (req: Request) => this.onRequest(req));
  }

  private onRequest(req: Request): void {
    const url = req.url();
    const method = req.method();
    if (method !== "POST" && method !== "PUT") return;
    if (!looksLikeAnalytics(url)) return;
    const body = req.postData();
    const ts = Date.now();
    this.rawRequests.push({ url, body, ts });
    const parsed = tryParseJson(body);
    // Body can be either a single event object or an array of events.
    const items: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
    let recordedAny = false;
    for (const item of items) {
      const fromBody = extractEventName(item);
      if (!fromBody) continue;
      this.events.push({ name: fromBody.name, ts, url, payload: fromBody.props });
      recordedAny = true;
    }
    if (recordedAny) return;
    // Fallback: fish event name out of the URL's eventName= query param.
    const fromUrl = extractEventNameFromUrl(url);
    if (!fromUrl) return;
    const payload =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    this.events.push({ name: fromUrl, ts, url, payload });
  }

  list(): CapturedEvent[] {
    return [...this.events];
  }

  rawCount(): number {
    return this.rawRequests.length;
  }

  hasEvent(name: string): boolean {
    return this.events.some((e) => e.name === name);
  }

  findEvent(name: string): CapturedEvent | undefined {
    return this.events.find((e) => e.name === name);
  }

  filter(predicate: (e: CapturedEvent) => boolean): CapturedEvent[] {
    return this.events.filter(predicate);
  }

  clear(): void {
    this.events = [];
    this.rawRequests = [];
  }
}
