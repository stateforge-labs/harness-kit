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

/** The event's native refusal, shared by the compiled client, the runtime shim and the generated curl script. */
export function refusal(harness: string, event: string | undefined, reason: string): string {
  const reply = { deny: { reason } };
  if (harness === Harness.Antigravity) return JSON.stringify(encodeAntigravityOutput(reply, event));
  const rules = OUTPUT_RULES[harness];
  return rules ? JSON.stringify(encodeHookOutput(reply, event, rules)) : EMPTY;
}

/** If the payload could not be read, an installed command still knows which event to refuse. */
export function fallbackAnswer(harness: string, body: string, env: Pick<ShimEnv, "failClosed" | "denyReason"> | undefined, event?: string): string {
  if (!env?.failClosed) return EMPTY;
  const payload = parsePayload(body);
  const name = harness === Harness.Antigravity && typeof payload?.hookEventName === "string" ? payload.hookEventName : payload?.hook_event_name;
  return refusal(harness, typeof name === "string" ? name : event, env.denyReason);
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
