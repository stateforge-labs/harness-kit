import type { AgentEnd, AgentEngineImpl, AgentEngineRun, AgentRunInput } from "../agent/engine.ts";
import type { AgentEvent, StoreKey } from "../agent/types.ts";
import { Engine } from "../core/capability.ts";
import type { RunFailure } from "../core/failure.ts";
import { fail, ok, type Result } from "../core/result.ts";
import { ToolClass } from "../constants.ts";
import { asSessionId, type SessionId } from "../core/session.ts";
import { settle } from "../driver/execute.ts";
import { Parrot, ParrotText } from "./parrot-constants.ts";

/** How a parrot behaves beyond repeating its prompt. */
export interface FakeHarnessBehaviour {
  readonly echo?: readonly string[];
  readonly holdOpen?: boolean;
}

/** The sessions one parrot has seen, for the runs without a store. */
export type Nest = Set<string>;

interface Perch {
  readonly behaviour: FakeHarnessBehaviour;
  readonly nest: Nest;
  readonly input: AgentRunInput;
  readonly number: number;
  readonly emit: (event: AgentEvent) => void;
  readonly cancelled: Promise<void>;
}

const keyOf = (sessionId: string): StoreKey => ({ projectKey: Parrot.ProjectKey, sessionId });

const wordsIn = (text: string): number => text.split(" ").length;

const storeFailure = (): RunFailure => ({ kind: "store-failed", message: ParrotText.StoreFailed, reason: ParrotText.StoreFailed });

async function knows(perch: Perch, sessionId: SessionId): Promise<Result<boolean, RunFailure>> {
  const store = perch.input.start.store;
  if (store === undefined) {
    return ok(perch.nest.has(sessionId));
  }
  const loaded = await settle(() => store.load(keyOf(sessionId)));
  return loaded.ok ? ok(loaded.value !== null) : fail(storeFailure());
}

async function sessionOf(perch: Perch): Promise<Result<SessionId, RunFailure>> {
  const resumed = perch.input.start.resume?.sessionId;
  if (resumed === undefined) {
    return ok(asSessionId(`${Parrot.SessionPrefix}${perch.number}`) as SessionId);
  }
  const known = await knows(perch, resumed);
  if (!known.ok) {
    return fail(known.failure);
  }
  return known.value ? ok(resumed) : fail({ kind: "session-not-found", message: ParrotText.NoSuchSession, sessionId: resumed });
}

async function remember(perch: Perch, sessionId: SessionId, checkpoint: string, said: string): Promise<Result<null, RunFailure>> {
  perch.nest.add(sessionId);
  const store = perch.input.start.store;
  if (store === undefined) {
    return ok(null);
  }
  const entry = { uuid: checkpoint, json: JSON.stringify({ [ParrotText.Squawk]: said }) };
  const written = await settle(() => store.append(keyOf(sessionId), [entry]));
  return written.ok ? ok(null) : fail(storeFailure());
}

async function fly(perch: Perch): Promise<Result<AgentEnd, RunFailure>> {
  const { behaviour, input, emit } = perch;
  emit({ kind: "started", engine: Engine.Sdk });
  const session = await sessionOf(perch);
  if (!session.ok) {
    return fail(session.failure);
  }
  const sessionId = session.value;
  const checkpoint = `${Parrot.CheckpointPrefix}${perch.number}`;
  const echoed = behaviour.echo?.join(" ");
  const said = `${ParrotText.Squawk} ${echoed ?? input.start.prompt}`;
  const usage = { turn: 1, model: Parrot.Model, input: wordsIn(input.start.prompt), cacheWrite: 0, cacheRead: 0, output: wordsIn(said) };
  emit({ kind: "session", id: sessionId, checkpoint });
  emit({ kind: "turn", n: usage.turn });
  emit({ kind: "text", text: said });
  if (echoed !== undefined) {
    emit({ kind: "tool", id: checkpoint, name: Parrot.Tool, class: ToolClass.Other, target: echoed });
  }
  emit({ kind: "usage", ...usage });
  if (behaviour.holdOpen === true) {
    await perch.cancelled;
  }
  if (input.signal.aborted) {
    return fail({ kind: "cancelled", message: ParrotText.Cancelled });
  }
  const output = input.start.outputSchema === undefined ? null : { [ParrotText.Squawk]: input.start.prompt };
  if (output !== null) {
    emit({ kind: "output", value: output });
  }
  const kept = await remember(perch, sessionId, checkpoint, said);
  if (!kept.ok) {
    return fail(kept.failure);
  }
  return ok({ output: { text: said, output, sessionId, checkpoint, turns: usage.turn, usage: [usage], model: Parrot.Model }, stderrTail: "" });
}

interface Flight {
  push(event: AgentEvent): void;
  land(): void;
  readonly events: AsyncIterable<AgentEvent>;
}

function flight(): Flight {
  const queue: AgentEvent[] = [];
  let landed = false;
  let wake: () => void = () => {};
  async function* events(): AsyncGenerator<AgentEvent> {
    while (!landed || queue.length > 0) {
      const next = queue.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  }
  return {
    push(event) {
      queue.push(event);
      wake();
    },
    land() {
      landed = true;
      wake();
    },
    events: events(),
  };
}

function takeOff(behaviour: FakeHarnessBehaviour, nest: Nest, input: AgentRunInput, number: number): AgentEngineRun {
  const out = flight();
  let cancel: () => void = () => {};
  const cancelled = new Promise<void>((resolve) => {
    cancel = resolve;
  });
  if (input.signal.aborted) {
    cancel();
  }
  input.signal.addEventListener("abort", () => cancel(), { once: true });
  const done = fly({ behaviour, nest, input, number, emit: out.push, cancelled }).then((end) => {
    out.land();
    return end;
  });
  return { events: out.events, cancel: () => cancel(), done };
}

/** The agent engine of the parrot; `starts` records every run input it was given. */
export function parrotEngine(behaviour: FakeHarnessBehaviour, starts: AgentRunInput[]): AgentEngineImpl<"parrot"> {
  const nest: Nest = new Set();
  return {
    harness: Parrot.Id,
    start(input) {
      starts.push(input);
      return takeOff(behaviour, nest, input, starts.length);
    },
    describe: (input) =>
      ok({
        harness: Parrot.Id,
        engine: Engine.Sdk,
        entry: Parrot.Binary,
        options: {},
        env: { kind: "closed", inject: Object.keys(input.env), strip: [], set: [] },
        cwd: { kind: "given", retain: null },
        confinement: input.confinement,
        notes: [],
      }),
  };
}
