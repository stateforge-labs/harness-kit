import { AgentTree } from "../../../agent/constants.ts";
import type { AgentEnd, AgentRunInput } from "../../../agent/engine.ts";
import type { HookObserver } from "../../../agent/hook-observer.ts";
import { channel } from "../../../agent/fold.ts";
import { asSessionId } from "../../../core/session.ts";
import type { AgentEvent } from "../../../agent/types.ts";
import type { Clock } from "../../../core/io.ts";
import { UnavailableReason, type RunFailure } from "../../../core/failure.ts";
import { FAILURE_TAIL_BYTES } from "../../../core/engine-constants.ts";
import { tailBytes } from "../../../core/limits.ts";
import { fail, ok, type Result } from "../../../core/result.ts";
import { EnvVar } from "../../../env.ts";
import { LINE_LIMIT, Message } from "./constants.ts";
import { conversation, type Ending, type Happening } from "./conversation.ts";
import { keeper, NOTHING_HELD, type Keeper } from "./keeper.ts";
import { piecesOf } from "./pieces.ts";
import { placesOf } from "./places.ts";
import type { Restored } from "./restore.ts";
import { cancelled, unavailable } from "./failures.ts";
import { effortWord } from "./effort.ts";
import { childBaseUrl } from "./launch.ts";
import { lineReader } from "./lines.ts";
import type { FinishingTool } from "./output-tool.ts";
import { RunMessage, RunTiming } from "./parent-constants.ts";
import { encodeLine, readChildLine } from "./parent-protocol.ts";
import { runHooks, type RunHooks } from "./run-hooks.ts";
import type { InitMessage } from "./protocol.ts";
import type { ChildSession } from "./session.ts";
import type { RunToolHost } from "./tool-host.ts";

export interface RunParts {
  readonly input: AgentRunInput;
  readonly entry: string;
  readonly tools: RunToolHost;
  readonly finishing: FinishingTool | null;
  readonly restored: Restored | null;
  launch(): ChildSession;
  readonly signal: AbortSignal;
  emit(event: AgentEvent): void;
}

export interface Ran {
  readonly result: Result<AgentEnd, RunFailure>;
  readonly tree: AgentTree;
}

function wordOf(input: RunParts["input"]): string | null {
  const word = effortWord(input.start.effort, input.start.model ?? "");
  return word.ok ? word.value : null;
}

function initOf(parts: RunParts): InitMessage {
  const { input, entry, tools } = parts;
  const { credential, dirs } = input.options;
  return {
    type: Message.Init,
    entry,
    key: input.env[EnvVar.AnthropicApiKey] ?? "",
    baseUrl: childBaseUrl(credential.baseUrl),
    model: input.start.model ?? "",
    instructions: input.start.instructions,
    tools: tools.tools,
    cwd: dirs.cwd,
    configDir: dirs.configDir,
    effort: wordOf(input),
    keep: input.start.store !== undefined,
    restore: (parts.restored?.info ?? null) as InitMessage["restore"],
  };
}

function opening(parts: RunParts): readonly string[] {
  const restoring = (parts.restored?.messages ?? []).flatMap((message) => piecesOf(message).map((piece) => encodeLine({ type: Message.Restore, ...piece })));
  return [...restoring, encodeLine(initOf(parts))];
}

function sessionTeller(parts: RunParts): (sessionId: string) => Keeper | null {
  const { input, restored, emit } = parts;
  const { store } = input.start;
  return (sessionId) => {
    let shown = restored?.checkpoint ?? null;
    const id = asSessionId(sessionId);
    const tell = (): void => (id === null ? undefined : emit({ kind: "session", id, checkpoint: shown }));
    const moved = (checkpoint: string | null): void => {
      if (checkpoint !== shown) {
        shown = checkpoint;
        tell();
      }
    };
    tell();
    if (store === undefined) {
      return null;
    }
    const held = restored?.held ?? NOTHING_HELD;
    return keeper({ store, sessionId, held, places: placesOf(input.options.dirs), redact: input.redact, onStored: moved });
  };
}

function within(work: Promise<void>, clock: Clock, ms: number): Promise<void> {
  let stopTimer: () => void = () => undefined;
  const limit = new Promise<void>((resolve) => {
    stopTimer = clock.after(ms, resolve);
  });
  return Promise.race([work, limit]).then(() => stopTimer());
}

function listen(session: ChildSession, push: (happening: Happening) => void): Promise<void> {
  const read = (line: string): void => {
    const message = readChildLine(line);
    push(message === null ? { kind: "garbled" } : { kind: "said", message });
  };
  session.onData(lineReader(LINE_LIMIT, read, () => push({ kind: "garbled" })));
  return new Promise<void>((resolve) => {
    session.onExit((code, signal) => {
      resolve();
      push({ kind: "exited", code, signal });
    });
  });
}

function hooksOf(parts: RunParts): (sessionId: string) => RunHooks | null {
  const target = parts.input.start.hooks;
  const observer: HookObserver = {
    refused: (r) => parts.emit({ kind: "refused", source: "hook", ...r }),
    ended: (id, outcome) => parts.emit({ kind: "tool-end", id, outcome }),
    context: () => undefined,
    stopCheck: () => undefined,
  };
  return (sessionId) =>
    target === undefined ? null : runHooks({ pipeline: target.pipeline, sessionId, model: parts.input.start.model ?? "", tools: parts.tools.runTools, observer });
}

async function heard(happenings: AsyncIterable<Happening>, state: ReturnType<typeof conversation>): Promise<Ending> {
  for await (const happening of happenings) {
    const reached = state.hear(happening);
    if (reached !== null) {
      return reached;
    }
  }
  return { result: fail(cancelled()), trusted: false };
}

function lastWords(parts: RunParts, session: ChildSession): Promise<string> {
  return Promise.resolve()
    .then(() => parts.input.redact(tailBytes(session.stderrTail(), FAILURE_TAIL_BYTES)))
    .then(undefined, () => "");
}

interface Talked {
  readonly ending: Ending;
  readonly gone: Promise<void>;
  stored(): Promise<void>;
}

async function talk(parts: RunParts, session: ChildSession, calls: AbortSignal): Promise<Talked> {
  const happenings = channel<Happening>();
  const gone = listen(session, happenings.push);
  const stopReady = parts.input.clock.after(RunTiming.ReadyLimitMs, () => happenings.push({ kind: "unready" }));
  const abort = (): void => happenings.push({ kind: "aborted" });
  parts.signal.addEventListener("abort", abort, { once: true });
  const hooks = hooksOf(parts);
  let kept: Keeper | null = null;
  const tell = sessionTeller(parts);
  const opened = (sessionId: string): Keeper | null => (kept = tell(sessionId));
  const resumedId = parts.restored?.sessionId ?? null;
  const state = conversation({ input: parts.input, session, tools: parts.tools, finishing: parts.finishing, hooks, calls, resumedId, opened, emit: parts.emit, push: happenings.push, readied: stopReady });
  const faulted = (): Ending => ({ result: fail(unavailable(RunMessage.RunFailed, UnavailableReason.InternalError)), trusted: false });
  const ending = await Promise.resolve()
    .then(() => opening(parts).forEach((line) => session.send(line)))
    .then(() => heard(happenings.iterable, state))
    .then(undefined, faulted);
  stopReady();
  state.stop();
  parts.signal.removeEventListener("abort", abort);
  happenings.close();
  const stored = (): Promise<void> => Promise.resolve(kept?.settled()).then(() => undefined);
  return { ending, gone, stored };
}

/** Starts the child, talks with it until the run has a result, and leaves no process behind that it can reach. */
export async function runSession(parts: RunParts): Promise<Ran> {
  const started = await Promise.resolve()
    .then(() => ok(parts.launch()))
    .then(undefined, () => fail(unavailable(RunMessage.SpawnFailed)));
  if (!started.ok) {
    return { result: fail(started.failure), tree: AgentTree.Gone };
  }
  const session = started.value;
  const calls = new AbortController();
  const { ending, gone, stored } = await talk(parts, session, calls.signal);
  calls.abort();
  if (ending.trusted) {
    session.send(encodeLine({ type: Message.Close }));
    await within(gone, parts.input.clock, RunTiming.ExitGraceMs);
  }
  await session.kill();
  const tree = await session.reap();
  await within(stored(), parts.input.clock, RunTiming.StoreGraceMs);
  const stderrTail = await lastWords(parts, session);
  const result = ending.result;
  return { result: result.ok ? ok({ output: result.value, stderrTail }) : fail(result.failure), tree };
}
