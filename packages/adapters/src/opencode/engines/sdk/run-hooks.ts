import { adapters, continueText, denyText, handle, Harness, type Handled, type HarnessAdapter, type Pipeline } from "@stateforge-labs/harness-hooks";
import { HOOK_BROKEN } from "../../../agent/constants.ts";
import { observe, observeBroken, type HookObserver } from "../../../agent/hook-observer.ts";
import { BROKEN_DENY } from "../../../agent/hook-verdict.ts";
import { neutralAdapter } from "../../../agent/neutral-adapter.ts";
import type { RunTools } from "../../../agent/tool-names.ts";
import { HookEvent, HookValue } from "./hook-constants.ts";
import { Part } from "./constants.ts";
import type { AnswerPart } from "./protocol.ts";
import type { ToolAnswer } from "./tool-host.ts";

export interface HookCall {
  readonly name: string;
  readonly callId: string;
  readonly input: unknown;
}

export interface Gate {
  readonly refused: string | null;
  readonly context: string | null;
}

export interface StopVerdict {
  readonly broken: boolean;
  readonly next: string | null;
}

/** The consumer's pipeline, asked in this process at each point of a run. */
export interface RunHooks {
  opening(prompt: string): Promise<string>;
  beforeTool(call: HookCall): Promise<Gate>;
  afterTool(call: HookCall, answered: ToolAnswer): Promise<string | null>;
  stop(): Promise<StopVerdict>;
}

export interface RunHooksParts {
  readonly pipeline: Pipeline;
  readonly sessionId: string;
  readonly model: string;
  readonly tools: RunTools;
  readonly observer: HookObserver;
}

export const labelled = (context: string): string => `${HookValue.ContextLabel}${context}`;

function joined(contexts: readonly (string | undefined)[]): string | null {
  const said = contexts.filter((context): context is string => context !== undefined && context !== "");
  return said.length === 0 ? null : said.join(HookValue.ContextGap);
}

function outcomeOf({ ok, content }: ToolAnswer) {
  if (ok) {
    return { status: HookValue.Completed, result: { output: content, content, metadata: {} } };
  }
  const message = content.flatMap((part) => (part.type === Part.Text ? [part.text] : [])).join(HookValue.ErrorGap);
  return { status: HookValue.Failed, error: { message } };
}

export function runHooks(parts: RunHooksParts): RunHooks {
  const found = adapters.get(Harness.OpenCode) as HarnessAdapter;
  const adapter = neutralAdapter(found, parts.tools);
  let prompts = 0;

  const asked = (event: string, payload: Readonly<Record<string, unknown>>): Promise<Handled> => {
    const common = { hook_event_name: event, sessionID: parts.sessionId, session_id: parts.sessionId, agent: HookValue.Agent };
    return handle(adapter, { ...common, ...payload }, parts.pipeline, { strict: { deny: BROKEN_DENY } });
  };

  const toolPayload = (call: HookCall) => ({ id: call.callId, messageID: call.callId, tool: call.name, input: call.input });

  const contextOf = async (event: string, payload: Readonly<Record<string, unknown>>): Promise<string | undefined> => {
    const handled = await asked(event, payload);
    await observe(handled, undefined, parts.observer);
    return handled.reply.context;
  };

  return {
    async opening(prompt) {
      prompts += 1;
      const started = await contextOf(HookEvent.SessionStart, { model: { id: parts.model, providerID: HookValue.Provider } });
      const submitted = await contextOf(HookEvent.Prompt, { messageID: `${HookValue.MessagePrefix}${prompts}`, delivery: HookValue.Delivery, prompt: { text: prompt } });
      const context = joined([started, submitted]);
      return context === null ? prompt : `${labelled(context)}${HookValue.ContextGap}${prompt}`;
    },
    async beforeTool(call) {
      const handled = await asked(HookEvent.BeforeTool, toolPayload(call));
      if (handled.unanswered !== null) {
        await observeBroken(handled, call.callId, parts.observer);
        return { refused: HOOK_BROKEN, context: null };
      }
      const deny = handled.reply.deny ?? handled.reply.ask;
      await observe({ ...handled, reply: { ...handled.reply, ...(deny === undefined ? {} : { deny }) } }, call.callId, parts.observer);
      return { refused: deny === undefined ? null : denyText(deny), context: handled.reply.context ?? null };
    },
    async afterTool(call, answered) {
      const context = await contextOf(HookEvent.AfterTool, { ...toolPayload(call), ...outcomeOf(answered) });
      return context ?? null;
    },
    async stop() {
      const handled = await asked(HookEvent.Stop, { background: [] });
      const { reply, unanswered } = handled;
      return { broken: unanswered !== null, next: reply.continue === undefined ? null : continueText(reply.continue) };
    },
  };
}
