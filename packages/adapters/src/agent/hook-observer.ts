import { denyText, type Deny, type Handled } from "@stateforge-labs/harness-hooks";
import { HOOK_BROKEN } from "./constants.ts";
import { BROKEN_DENY, CONTEXT_POINTS, RAN_OUTCOMES } from "./hook-verdict.ts";
import type { HookPoint } from "./constants.ts";
import type { ToolOutcome } from "../core/run.ts";

/** What the consumer hears about the pipeline's answers; the observer decides nothing. */
export interface HookObserver {
  refused(r: { readonly id: string; readonly tool: string; readonly reason: string; readonly text: string | null; readonly server?: string }): void;
  ended(id: string, outcome: ToolOutcome): void;
  context(point: HookPoint, text: string): void;
  stopCheck(broken: boolean): void;
}

const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

async function notify(call: () => void): Promise<void> {
  await Promise.allSettled([Promise.resolve().then(call)]);
}

const toolName = (handled: Handled): string | null => handled.decoded.event?.tool?.name ?? text(handled.common.tool_name);

const owner = (handled: Handled): { readonly server?: string } => {
  const server = handled.decoded.event?.tool?.server;
  return server ? { server } : {};
};

const callId = (handled: Handled, toolUseId: string | undefined): string => handled.decoded.event?.tool?.callId ?? toolUseId ?? "";

function refusedName(handled: Handled, deny: Deny): string | null {
  const name = toolName(handled);
  if (name !== null) return name;
  return deny === BROKEN_DENY ? "" : null;
}

async function observeRan({ decoded }: Handled, id: string, observer: HookObserver): Promise<void> {
  const outcome = decoded.event ? RAN_OUTCOMES[decoded.event.kind] : undefined;
  if (outcome !== undefined) {
    await notify(() => observer.ended(id, outcome));
  }
}

export async function observeStopCheck(broken: boolean, observer: HookObserver): Promise<void> {
  await notify(() => observer.stopCheck(broken));
}

/** Tells the observer of a gate call that is refused because there is no answer to give. */
export async function observeBroken(handled: Handled, toolUseId: string | undefined, observer: HookObserver): Promise<void> {
  const refusal = { id: callId(handled, toolUseId), tool: toolName(handled) ?? "", reason: HOOK_BROKEN, text: null, ...owner(handled) };
  await notify(() => observer.refused(refusal));
}

/** Tells the observer what the pipeline answered; an observer that throws never changes the answer. */
export async function observe(handled: Handled, toolUseId: string | undefined, observer: HookObserver): Promise<void> {
  const { reply, decoded } = handled;
  const { deny } = reply;
  const name = deny ? refusedName(handled, deny) : null;
  if (deny && name !== null) {
    const id = callId(handled, toolUseId);
    const refusal = { id, tool: name, reason: deny.reason, text: text(denyText(deny)), ...owner(handled) };
    await observeRan(handled, id, observer);
    await notify(() => observer.refused(refusal));
  }
  const point = decoded.event ? CONTEXT_POINTS[decoded.event.kind] : undefined;
  if (reply.context && point !== undefined) {
    const { context } = reply;
    await notify(() => observer.context(point, context));
  }
}
