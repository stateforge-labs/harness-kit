import { encodeAntigravityOutput } from "../../src/adapters/antigravity/output.ts";
import { encodeHookOutput, type HookOutputRules } from "../../src/adapters/hook-output.ts";
import { output as claudeOutput } from "../../src/adapters/claude/output.ts";
import { output as codexOutput } from "../../src/adapters/codex/output.ts";
import { FAIL_CLOSED_HARNESSES, EMPTY_ANSWER } from "./constants.ts";

const OUTPUT_RULES: Readonly<Record<string, HookOutputRules>> = { [FAIL_CLOSED_HARNESSES.claude]: claudeOutput, [FAIL_CLOSED_HARNESSES.codex]: codexOutput };

/** The harness's refusal, for `HOOK_SHIM_FAIL=closed` (as the shim gives it). Loaded only then, so the fail-open path stays small. */
export function failClosedAnswer(harness: string, body: string, denyReason: string): string {
  const rules = OUTPUT_RULES[harness];
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return EMPTY_ANSWER;
  }
  if (harness === FAIL_CLOSED_HARNESSES.antigravity) {
    const name = typeof payload === "object" && payload !== null && typeof (payload as { hookEventName?: unknown }).hookEventName === "string"
      ? (payload as { hookEventName: string }).hookEventName
      : typeof payload === "object" && payload !== null && typeof (payload as { hook_event_name?: unknown }).hook_event_name === "string"
        ? (payload as { hook_event_name: string }).hook_event_name
        : undefined;
    return JSON.stringify(encodeAntigravityOutput({ deny: { reason: denyReason } }, name));
  }
  if (!rules) return EMPTY_ANSWER;
  const name = typeof payload === "object" && payload !== null && typeof (payload as { hook_event_name?: unknown }).hook_event_name === "string" ? (payload as { hook_event_name: string }).hook_event_name : undefined;
  return JSON.stringify(encodeHookOutput({ deny: { reason: denyReason } }, name, rules));
}
