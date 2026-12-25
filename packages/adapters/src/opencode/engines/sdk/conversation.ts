import type { AgentRunInput } from "../../../agent/engine.ts";
import type { AgentEvent, AgentOutput } from "../../../agent/types.ts";
import type { RunFailure } from "../../../core/failure.ts";
import { FAILURE_TAIL_BYTES } from "../../../core/engine-constants.ts";
import { tailBytes } from "../../../core/limits.ts";
import { fail, ok, type Result } from "../../../core/result.ts";
import { LINE_LIMIT, Message, Part } from "./constants.ts";
import { decoder } from "./decode.ts";
import { cancelled, exited, failureOf, unavailable, unparsable } from "./failures.ts";
import { RunMessage, RunTiming } from "./parent-constants.ts";
import { encodeLine } from "./parent-protocol.ts";
import type { ChildMessage, ToolCallMessage } from "./protocol.ts";
import type { ChildSession } from "./session.ts";
import type { RunToolHost, ToolAnswer } from "./tool-host.ts";

/** What can happen to a run, one at a time. */
export type Happening =
  | { readonly kind: "said"; readonly message: ChildMessage }
  | { readonly kind: "garbled" }
  | { readonly kind: "exited"; readonly code: number | null; readonly signal: string | null }
  | { readonly kind: "aborted" }
  | { readonly kind: "unready" }
  | { readonly kind: "deaf" };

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
  readonly calls: AbortSignal;
  emit(event: AgentEvent): void;
  push(happening: Happening): void;
  readied(): void;
}

const broken = (failure: RunFailure): Ending => ({ result: fail(failure), trusted: false });
const settled = (result: Result<AgentOutput, RunFailure>): Ending => ({ result, trusted: true });

/** The state of one talk: waiting for ready, then running, then over. */
export function conversation(parts: ConversationParts): Conversation {
  const { input, session, tools } = parts;
  const own = new Set(tools.tools.map((tool) => tool.name));
  const read = decoder({ redact: input.redact, runTools: tools.runTools, own });
  let ready = false;
  let aborted = false;
  let stopGrace: () => void = () => undefined;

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

  const answer = async (call: ToolCallMessage): Promise<void> => {
    const stop = new AbortController();
    running.set(call.ask, stop);
    const answered = await Promise.resolve()
      .then(() => tools.call(call.name, call.input, stop.signal))
      .then(undefined, (): ToolAnswer => ({ ok: false, content: [{ type: Part.Text, text: RunMessage.RunFailed }] }));
    running.delete(call.ask);
    if (!stop.signal.aborted) {
      session.send(lineOf(call.ask, answered));
    }
  };

  const offered = (names: readonly string[]): Ending | null => {
    if (ready) {
      return broken(unparsable(RunMessage.OutOfPlace));
    }
    const same = names.length === own.size && new Set(names).size === own.size && names.every((name) => own.has(name));
    if (!same) {
      return broken(unavailable(RunMessage.OtherTools));
    }
    ready = true;
    parts.readied();
    session.send(encodeLine({ type: Message.Prompt, text: input.start.prompt }));
    return null;
  };

  const said = (message: ChildMessage): Ending | null => {
    if (message.type === Message.Failed) {
      return settled(fail(aborted ? cancelled() : failureOf(message, input.redact)));
    }
    if (message.type === Message.Ready) {
      return offered(message.tools);
    }
    if (!ready) {
      return broken(unparsable(RunMessage.OutOfPlace));
    }
    if (message.type === Message.Ended) {
      return settled(aborted ? fail(cancelled()) : ok(read.output()));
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
    if (!own.has(message.name)) {
      return broken(unparsable(RunMessage.ForeignCall));
    }
    if (!aborted) {
      answer(message).then(undefined, () => undefined);
    }
    return null;
  };

  const abort = (): Ending | null => {
    if (!ready) {
      return broken(cancelled());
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
        return said(happening.message);
      }
      if (happening.kind === "aborted") {
        return abort();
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
