import { ClaudeHook, adapters, handle, Harness, mergeReplies, type Handled, type HarnessAdapter } from "@stateforge-labs/harness-hooks";
import { NO_RUN_TOOLS, type RunTools } from "../../agent/tool-names.ts";
import type { HookTarget } from "../../agent/types.ts";
import { HookBrokenError } from "./broken.ts";
import { BLOCKING_EVENTS, BROKEN_DENY, GATE_EVENTS, HookFailureMode } from "./constants.ts";
import { neutralAdapter, withoutFinishingTool } from "./neutral-tools.ts";
import { observe, observeBroken, observeStopCheck, type HookObserver } from "../../agent/hook-observer.ts";
import { sessionStartGate, syntheticSessionStart, type SessionStartGate } from "./session-start.ts";

/** An SDK hook callback: the input of one hook event in, the hook output out. */
export type HookCallbackBody = (
  input: Record<string, unknown>,
  toolUseId: string | undefined,
  ctx: { readonly signal: AbortSignal },
) => Promise<Record<string, unknown>>;

/** One matcher entry of the `hooks` option. With `onFailure`, a callback that throws blocks the action. */
export interface ClaudeHookMatcher {
  readonly matcher?: string;
  readonly timeout?: number;
  readonly onFailure?: "block";
  readonly hooks: readonly HookCallbackBody[];
}

/** The `hooks` option of the Claude Agent SDK: per event, matcher entries that hold callbacks. */
export interface ClaudeHookOption {
  readonly [event: string]: readonly ClaudeHookMatcher[];
}

const EVENTS: readonly string[] = Object.values(ClaudeHook).sort();

const asBody = (body: unknown): Record<string, unknown> =>
  typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};

function callbackFor(
  event: string,
  adapter: NonNullable<ReturnType<typeof adapters.get>>,
  target: HookTarget,
  observer: HookObserver,
  gate: SessionStartGate,
): HookCallbackBody {
  const answered = async (input: Record<string, unknown>, toolUseId: string | undefined): Promise<Handled> => {
    const handled = await handle(adapter, input, target.pipeline, { strict: { deny: BROKEN_DENY } });
    if (handled.unanswered !== null && GATE_EVENTS.includes(event)) {
      await observeBroken(handled, toolUseId, observer);
      throw new HookBrokenError(handled.unanswered);
    }
    await observe(handled, toolUseId, observer);
    return handled;
  };
  const stopChecked = async (input: Record<string, unknown>, toolUseId: string | undefined): Promise<Handled> => {
    await observeStopCheck(true, observer);
    const handled = await answered(input, toolUseId);
    await observeStopCheck(handled.unanswered !== null, observer);
    return handled;
  };
  const run = event === ClaudeHook.Stop ? stopChecked : answered;
  if (event === ClaudeHook.SessionStart) {
    return async (input, toolUseId) => {
      gate.take();
      return asBody((await run(input, toolUseId)).body);
    };
  }
  if (event === ClaudeHook.UserPromptSubmit) {
    return async (input, toolUseId) => {
      if (!gate.take()) return asBody((await run(input, toolUseId)).body);
      const started = await run(syntheticSessionStart(input, ClaudeHook.SessionStart), undefined);
      const prompt = await run(input, toolUseId);
      const context = started.reply.context;
      if (!context) return asBody(prompt.body);
      return asBody(adapter.encode(mergeReplies({ context }, prompt.reply), input));
    };
  }
  return async (input, toolUseId) => asBody((await run(input, toolUseId)).body);
}

function answeringFinishingTool(callback: HookCallbackBody, tools: RunTools): HookCallbackBody {
  return async (input, toolUseId, ctx) => {
    const rest = withoutFinishingTool(input, tools);
    return rest === null ? {} : callback(rest, toolUseId, ctx);
  };
}

function matcherOf(event: string, callback: HookCallbackBody): ClaudeHookMatcher {
  const hooks = [callback];
  return BLOCKING_EVENTS.includes(event) ? { onFailure: HookFailureMode.Block, hooks } : { hooks };
}

/** One in-process callback per Claude hook event for the SDK hooks option; the first prompt of a run is preceded by an emulated SessionStart. */
export function claudeHookCallbacks(
  target: HookTarget,
  observer: HookObserver,
  tools: RunTools = NO_RUN_TOOLS,
  registry: ReadonlyMap<string, HarnessAdapter> = adapters,
): ClaudeHookOption {
  const found = registry.get(Harness.Claude);
  if (!found) return {};
  const adapter = neutralAdapter(found, tools);
  const gate = sessionStartGate();
  const out: Record<string, ClaudeHookMatcher[]> = {};
  for (const event of EVENTS) out[event] = [matcherOf(event, answeringFinishingTool(callbackFor(event, adapter, target, observer, gate), tools))];
  return out;
}
