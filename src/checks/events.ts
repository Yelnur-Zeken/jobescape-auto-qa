import type { CheckResult } from "../types.js";
import type { EventCapture } from "../lib/events.js";

export function checkEventFired(events: EventCapture, name: string): CheckResult {
  const ev = events.findEvent(name);
  return {
    id: `event_${name}`,
    description: `Event "${name}" fired`,
    verdict: ev ? "pass" : "fail",
    details: ev ? undefined : `not seen among ${events.list().length} captured events`,
    evidence: ev ? { eventPayload: ev.payload } : undefined,
  };
}
