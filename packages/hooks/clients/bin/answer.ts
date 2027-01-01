import { fallbackAnswer } from "../shim/fallback.ts";

/** Loaded only on a closed failure so a successful hook never imports the output schemas. */
export function failClosedAnswer(harness: string, body: string, denyReason: string, event?: string): string {
  return fallbackAnswer(harness, body, { failClosed: true, denyReason }, event);
}
