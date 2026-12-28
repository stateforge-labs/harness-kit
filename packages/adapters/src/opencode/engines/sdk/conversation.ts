import { HookPoint } from "../../../agent/constants.ts";
import { maxTurnsReached, noStructuredOutput } from "../../../agent/ends.ts";
import type { AgentRunInput } from "../../../agent/engine.ts";
import type { AgentEvent, AgentOutput } from "../../../agent/types.ts";
import { UnavailableReason, type RunFailure } from "../../../core/failure.ts";
import { FAILURE_TAIL_BYTES } from "../../../core/engine-constants.ts";
import { tailBytes } from "../../../core/limits.ts";
import { fail, ok, type Result } from "../../../core/result.ts";
import { ToolOutcome } from "../../../core/run.ts";
import { FailedReason, LINE_LIMIT, Message, Part } from "./constants.ts";
import { decoder } from "./decode.ts";
import { cancelled, exited, failureOf, unavailable, unparsable } from "./failures.ts";
import type { Keeper } from "./keeper.ts";
import type { FinishingTool } from "./output-tool.ts";
import { Asked, RunMessage, RunTiming } from "./parent-constants.ts";
import { encodeLine } from "./parent-protocol.ts";
import type { RequestMessage, AnswerPart, ChildMessage, KeptMessage, ToolCallMessage } from "./protocol.ts";
import { StoreMessage } from "./stored-constants.ts";
import { labelled, type Gate, type RunHooks, type StopVerdict } from "./run-hooks.ts";
import type { ChildSession } from "./session.ts";
import type { RunToolHost, ToolAnswer } from "./tool-host.ts";
import { turnCounter } from "./turns.ts";

/** What can happen to a run, one at a time. */
export type Happening =
  | { readonly kind: "said"; readonly message: ChildMessage }
  | { readonly kind: "garbled" }
  | { readonly kind: "exited"; readonly code: number | null; readonly signal: string | null }
  | { readonly kind: "aborted" }
  | { readonly kind: "unready" }
  | { readonly kind: "deaf" }
  | { readonly kind: "opened"; readonly text: string }
  | { readonly kind: "stopped"; readonly verdict: StopVerdict }
  | { readonly kind: "faulted" }
  | { readonly kind: "cleared"; readonly message: ChildMessage }
  | { readonly kind: "unkept"; readonly reason: string };

/** How the talk with the child ended. `trusted` says whether the child may still be asked to leave by itself. */
export interface Ending {
  readonly result: Result<AgentOutput, RunFailure>;
  readonly trusted: boolean;
}

export interface Conversation {
  hear(happening: Happening): Ending | null;
  stop(): void;
}

export interface ConversationParts {
  readonly input: AgentRunInput;
  readonly session: ChildSession;
  readonly tools: RunToolHost;
  readonly hooks: (sessionId: string) => RunHooks | null;
  readonly finishing: FinishingTool | null;
  readonly calls: AbortSignal;
  readonly resumedId: string | null;
  opened(sessionId: string): Keeper | null;
  emit(event: AgentEvent): void;
  push(happening: Happening): void;
  readied(): void;
}

const broken = (failure: RunFailure): Ending => ({ result: fail(failure), trusted: false });
const settled = (result: Result<AgentOutput, RunFailure>): Ending => ({ result, trusted: true });
const refusedAnswer = (text: string): ToolAnswer => ({ ok: false, content: [{ type: Part.Text, text }] });
const NO_GATE: Gate = { refused: null, context: null };
const unstored = (reason: string): Ending => broken({ kind: "store-failed", message: StoreMessage.Failed, reason });

const AFTER_STORING: readonly string[] = [Message.Request, Message.Ended, Message.Failed];

/** The state of one talk: waiting for ready, then running, then over. */
export function conversation(parts: ConversationParts): Conversation {
  const { input, session, tools, finishing } = parts;
  const turns = turnCounter(input.start.maxTurns);
  const own = new Set(tools.tools.map((tool) => tool.name));
  const read = decoder({ redact: input.redact, runTools: tools.runTools, own });
  let ready = false;
  let aborted = false;
  let busy = false;
  let hooks: RunHooks | null = null;
  let stopGrace: () => void = () => undefined;
  let keeper: Keeper | null = null;

  const running = new Map<number, AbortController>();
  parts.calls.addEventListener("abort", () => running.forEach((call) => call.abort()), { once: true });

  const lineOf = (ask: number, answered: ToolAnswer): string => {
    const line = encodeLine({ type: Message.Answer, ask, ok: answered.ok, content: answered.content });
    if (line.length <= LINE_LIMIT) {
      return line;
    }
    const text = answered.ok ? RunMessage.AnswerTooLarge : RunMessage.FailureTooLarge;
    return encodeLine({ type: Message.Answer, ask, ok: answered.ok, content: [{ type: Part.Text, text }] });
  };

  const carriedOut = async (call: ToolCallMessage, signal: AbortSignal): Promise<ToolAnswer> => {
    const gate = hooks === null ? NO_GATE : await hooks.beforeTool(call);
    if (signal.aborted) {
      return refusedAnswer(RunMessage.RunFailed);
    }
    if (gate.refused !== null) {
      return refusedAnswer(gate.refused);
    }
    const answered = await tools.call(call.name, call.input, signal);
    const after = hooks === null || signal.aborted ? null : await hooks.afterTool(call, answered);
    const added = [gate.context, after].flatMap((context): readonly AnswerPart[] => (context === null ? [] : [{ type: Part.Text, text: labelled(context) }]));
    return { ok: answered.ok, content: [...answered.content, ...added] };
  };

  const answer = async (call: ToolCallMessage): Promise<void> => {
    const stop = new AbortController();
    running.set(call.ask, stop);
    const answered = await Promise.resolve()
      .then(() => carriedOut(call, stop.signal))
      .then(undefined, () => refusedAnswer(RunMessage.RunFailed));
    running.delete(call.ask);
    const done = answered.ok && !stop.signal.aborted;
    parts.emit({ kind: "tool-end", id: call.callId, outcome: done ? ToolOutcome.Done : ToolOutcome.Failed });
    if (!stop.signal.aborted) {
      session.send(lineOf(call.ask, answered));
    }
  };

  const later = (work: Promise<Happening>): void => {
    work.then(parts.push, () => parts.push({ kind: "faulted" }));
  };

  const finish = (call: ToolCallMessage, finishingOf: FinishingTool): void => {
    const given = finishingOf.answer(call.input);
    session.send(lineOf(call.ask, { ok: given.ok, content: [{ type: Part.Text, text: given.text }] }));
  };

  const completed = (): Ending => {
    const output = finishing?.output();
    if (finishing !== null && output === undefined) {
      return settled(fail(noStructuredOutput()));
    }
    if (output !== undefined) {
      parts.emit({ kind: "output", value: output });
    }
    return settled(ok({ ...read.output(), output: output ?? null }));
  };

  const outOfTurns = (): Ending => settled(fail(maxTurnsReached(turns.count())));

  const prompt = (text: string): void => {
    busy = true;
    session.send(encodeLine({ type: Message.Prompt, text }));
  };

  const open = (): void => {
    if (hooks === null) {
      prompt(input.start.prompt);
    } else {
      later(hooks.opening(input.start.prompt).then((text) => ({ kind: "opened", text })));
    }
  };

  const offered = (names: readonly string[], sessionId: string): Ending | null => {
    if (ready || (parts.resumedId !== null && sessionId !== parts.resumedId)) {
      return broken(unparsable(RunMessage.OutOfPlace));
    }
    const same = names.length === own.size && new Set(names).size === own.size && names.every((name) => own.has(name));
    if (!same) {
      return broken(unavailable(RunMessage.OtherTools));
    }
    ready = true;
    parts.readied();
    keeper = parts.opened(sessionId);
    hooks = parts.hooks(sessionId);
    open();
    return null;
  };

  const turnEnded = (): Ending | null => {
    if (!busy) {
      return broken(unparsable(RunMessage.OutOfPlace));
    }
    busy = false;
    if (aborted) {
      return settled(fail(cancelled()));
    }
    if (turns.over() && finishing?.output() === undefined) {
      return outOfTurns();
    }
    if (hooks === null) {
      return completed();
    }
    later(hooks.stop().then((verdict) => ({ kind: "stopped", verdict })));
    return null;
  };

  const stopped = (verdict: StopVerdict): Ending | null => {
    if (verdict.broken) {
      return settled(fail({ kind: "hook-broken", message: RunMessage.StopHookBroken, point: HookPoint.Stop }));
    }
    if (verdict.next === null) {
      return completed();
    }
    if (turns.spent()) {
      return outOfTurns();
    }
    finishing?.reopen();
    prompt(verdict.next);
    return null;
  };

  const requested = (message: RequestMessage): Ending | null => {
    const held = aborted || finishing?.done() === true;
    const asked = held ? Asked.Hold : turns.ask(message.retry);
    if (asked === Asked.Overtried) {
      return broken(unparsable(RunMessage.TooManyTries));
    }
    session.send(encodeLine({ type: Message.Go, ask: message.ask, send: asked === Asked.Send }));
    return null;
  };

  const kept = (message: KeptMessage): Ending | null => {
    if (keeper === null) {
      return broken(unparsable(RunMessage.OutOfPlace));
    }
    if (message.type === Message.Saved) {
      keeper.saved(message.order);
      return null;
    }
    const refused = keeper.record(message);
    return refused === null ? null : unstored(input.redact(refused));
  };

  const afterStoring = (message: ChildMessage, settling: Promise<string | null>): null => {
    later(settling.then((reason) => (reason === null ? { kind: "cleared", message } : { kind: "unkept", reason })));
    return null;
  };

  const said = (message: ChildMessage): Ending | null => {
    if (message.type === Message.Failed && message.reason === FailedReason.Export) {
      return unstored(input.redact(message.message));
    }
    if (message.type === Message.Failed) {
      return settled(fail(aborted ? cancelled() : failureOf(message, input.redact, input.clock.now())));
    }
    if (message.type === Message.Ready) {
      return offered(message.tools, message.session);
    }
    if (!ready) {
      return broken(unparsable(RunMessage.OutOfPlace));
    }
    if (message.type === Message.Record || message.type === Message.Saved) {
      return kept(message);
    }
    if (message.type === Message.Ended) {
      return turnEnded();
    }
    if (message.type === Message.Event) {
      if (!aborted) {
        read.feed(message.event, message.data).forEach(parts.emit);
      }
      return null;
    }
    if (message.type === Message.CancelCall) {
      running.get(message.ask)?.abort();
      return null;
    }
    if (!busy) {
      return broken(unparsable(RunMessage.OutOfPlace));
    }
    if (message.type === Message.Request) {
      return requested(message);
    }
    if (!own.has(message.name)) {
      return broken(unparsable(RunMessage.ForeignCall));
    }
    if (aborted) {
      return null;
    }
    if (finishing !== null && message.name === finishing.tool.name) {
      finish(message, finishing);
    } else {
      answer(message).then(undefined, () => parts.push({ kind: "faulted" }));
    }
    return null;
  };

  const abort = (): Ending | null => {
    if (!ready) {
      return broken(cancelled());
    }
    if (!busy) {
      return settled(fail(cancelled()));
    }
    aborted = true;
    session.send(encodeLine({ type: Message.Interrupt }));
    stopGrace = input.clock.after(RunTiming.InterruptGraceMs, () => parts.push({ kind: "deaf" }));
    return null;
  };

  return {
    stop: () => stopGrace(),
    hear(happening) {
      if (happening.kind === "said") {
        if (keeper !== null && AFTER_STORING.includes(happening.message.type)) {
          return afterStoring(happening.message, keeper.settled());
        }
        return said(happening.message);
      }
      if (happening.kind === "cleared") {
        return said(happening.message);
      }
      if (happening.kind === "unkept") {
        return unstored(happening.reason);
      }
      if (happening.kind === "aborted") {
        return abort();
      }
      if (happening.kind === "opened") {
        prompt(happening.text);
        return null;
      }
      if (happening.kind === "stopped") {
        return stopped(happening.verdict);
      }
      if (happening.kind === "faulted") {
        return broken(unavailable(RunMessage.RunFailed, UnavailableReason.InternalError));
      }
      if (happening.kind === "garbled") {
        return broken(unparsable(RunMessage.Garbled));
      }
      if (happening.kind === "unready") {
        return ready ? null : broken(unavailable(RunMessage.NeverReady));
      }
      if (happening.kind === "deaf") {
        return broken(cancelled());
      }
      const stderrTail = input.redact(tailBytes(session.stderrTail(), FAILURE_TAIL_BYTES));
      return broken(aborted ? cancelled() : exited(RunMessage.Exited, happening.code, happening.signal, stderrTail));
    },
  };
}
