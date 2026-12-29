import { encodeAntigravityOutput } from "../../src/adapters/antigravity/output.ts";
import { encodeHookOutput, type HookOutputRules } from "../../src/adapters/hook-output.ts";
import { output as claudeOutput } from "../../src/adapters/claude/output.ts";
import { output as codexOutput } from "../../src/adapters/codex/output.ts";
import { Harness } from "../../src/core/event.ts";
import type { ShimEnv } from "../../src/env.ts";

const EMPTY = "{}";
const OUTPUT_RULES: Readonly<Record<string, HookOutputRules>> = { [Harness.Claude]: claudeOutput, [Harness.Codex]: codexOutput };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function parsePayload(body: string): Record<string, unknown> | undefined {
  try {
    const payload: unknown = JSON.parse(body);
    return isObject(payload) ? payload : undefined;
  } catch {
    return undefined;
  }
}

/** The answer a hook gives when the server did not: `{}`, or the harness's deny answer when the client fails closed. */
export function fallbackAnswer(harness: string, body: string, env: Pick<ShimEnv, "failClosed" | "denyReason"> | undefined): string {
  if (!env?.failClosed) return EMPTY;
  if (harness === Harness.Antigravity) {
    const payload = parsePayload(body);
    if (payload === undefined) return EMPTY;
    const name = typeof payload.hookEventName === "string" ? payload.hookEventName : typeof payload.hook_event_name === "string" ? payload.hook_event_name : undefined;
    return JSON.stringify(encodeAntigravityOutput({ deny: { reason: env.denyReason } }, name));
  }
  const rules = OUTPUT_RULES[harness];
  if (!rules) return EMPTY;
  const payload = parsePayload(body);
  if (payload === undefined) return EMPTY;
  const name = typeof payload.hook_event_name === "string" ? payload.hook_event_name : undefined;
  return JSON.stringify(encodeHookOutput({ deny: { reason: env.denyReason } }, name, rules));
}

/** The session and event name of a hook payload (each undefined when the payload lacks it). */
export function payloadIdentity(body: string): { session: string | undefined; event: unknown } {
  const payload = parsePayload(body);
  const session = typeof payload?.session_id === "string"
    ? payload.session_id
    : typeof payload?.conversationId === "string"
      ? payload.conversationId
      : undefined;
  return { session, event: payload?.hook_event_name ?? payload?.hookEventName };
}

/** Adds `systemMessage` (what Claude Code shows the user) to a JSON object answer; anything else is returned as it is. */
export function withSystemMessage(out: string, notice: string): string {
  try {
    const answer: unknown = JSON.parse(out);
    return isObject(answer) ? JSON.stringify({ ...answer, systemMessage: notice }) : out;
  } catch {
    return out;
  }
}
