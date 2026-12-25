import type { AgentRunInput } from "../../../agent/engine.ts";
import type { AgentResume, StoreEntry, TranscriptStore } from "../../../agent/types.ts";
import type { RunFailure } from "../../../core/failure.ts";
import { FAILURE_TAIL_BYTES } from "../../../core/engine-constants.ts";
import { tailBytes } from "../../../core/limits.ts";
import { fail, ok, type Result } from "../../../core/result.ts";
import { obj, parseJson } from "../../../core/rows.ts";
import { lastAnswer, type Held } from "./keeper.ts";
import { RunField } from "./parent-constants.ts";
import { placesOf, rewritten } from "./places.ts";
import { PROJECT_KEY, ResumedInfo, SESSION_FORMAT, StoreMessage } from "./stored-constants.ts";
import { storedMessage, type StoredMessage } from "./stored-shape.ts";

/** An earlier session as the child takes it up again. */
export interface Restored {
  readonly sessionId: string;
  readonly info: Readonly<Record<string, unknown>>;
  readonly messages: readonly string[];
  readonly held: Held;
  readonly checkpoint: string | null;
}

interface Session {
  readonly order: readonly string[];
  readonly messages: ReadonlyMap<string, StoredMessage>;
}

const unreadable = (reason: string): RunFailure => ({ kind: "store-failed", message: StoreMessage.Unreadable, reason });

const notFound = (sessionId: string): RunFailure => ({ kind: "session-not-found", message: StoreMessage.NotFound, sessionId });

const texts = (value: unknown): value is readonly string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

function headOrder(json: string, sessionId: string): Result<readonly string[], RunFailure> {
  const head = obj(parseJson(json));
  const format = head["format"];
  if (typeof format === "number" && format !== SESSION_FORMAT) {
    return fail(unreadable(`${StoreMessage.OtherFormat}: it says ${format}, this version reads ${SESSION_FORMAT}`));
  }
  const order = head["order"];
  const sound = format === SESSION_FORMAT && head["session"] === sessionId && Object.keys(head).length === 3 && texts(order) && new Set(order).size === order.length;
  return sound ? ok(order) : fail(unreadable(StoreMessage.BadHead));
}

function sessionOf(entries: readonly StoreEntry[], sessionId: string): Result<Session, RunFailure> {
  const messages = new Map<string, StoredMessage>();
  let head: string | null = null;
  for (const entry of entries) {
    const { uuid, json } = obj(entry);
    if (typeof uuid !== "string" || typeof json !== "string") {
      return fail(unreadable(StoreMessage.UnknownShape));
    }
    if (uuid === sessionId) {
      head = json;
      continue;
    }
    const message = storedMessage(parseJson(json));
    if (message === null || message.id !== uuid) {
      return fail(unreadable(StoreMessage.UnknownShape));
    }
    messages.set(uuid, message);
  }
  if (head === null) {
    return fail(unreadable(StoreMessage.NoHead));
  }
  const order = headOrder(head, sessionId);
  if (!order.ok) {
    return fail(order.failure);
  }
  return order.value.every((id) => messages.has(id)) ? ok({ order: order.value, messages }) : fail(unreadable(StoreMessage.Missing));
}

function cut(order: readonly string[], checkpoint: string | undefined): Result<readonly string[], RunFailure> {
  if (checkpoint === undefined) {
    return ok(order);
  }
  const at = order.indexOf(checkpoint);
  return at === -1 ? fail({ kind: "invalid-config", message: StoreMessage.BadCheckpoint, field: RunField.Checkpoint }) : ok(order.slice(0, at + 1));
}

function infoOf(sessionId: string, input: AgentRunInput): Readonly<Record<string, unknown>> {
  const now = input.clock.now();
  const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
  const location = { directory: input.options.dirs.cwd };
  return { id: sessionId, projectID: ResumedInfo.Project, cost: 0, tokens, time: { created: now, updated: now }, title: ResumedInfo.Title, location };
}

async function loaded(store: TranscriptStore, sessionId: string, redact: (text: string) => string): Promise<Result<readonly StoreEntry[] | null, RunFailure>> {
  return Promise.resolve()
    .then(() => store.load({ projectKey: PROJECT_KEY, sessionId }))
    .then(
      (entries) => ok(entries),
      (error: unknown) => fail({ kind: "store-failed", message: StoreMessage.NoLoad, reason: redact(tailBytes(String(error), FAILURE_TAIL_BYTES)) } as const),
    );
}

/** Reads the session a run takes up again, before any child is started. Without a store there is none to find. */
export async function restoreSession(input: AgentRunInput, resume: AgentResume): Promise<Result<Restored, RunFailure>> {
  const { store } = input.start;
  const { sessionId, checkpoint } = resume;
  if (store === undefined) {
    return fail(notFound(sessionId));
  }
  const entries = await loaded(store, sessionId, input.redact);
  if (!entries.ok) {
    return fail(entries.failure);
  }
  if (entries.value === null || (Array.isArray(entries.value) && entries.value.length === 0)) {
    return fail(notFound(sessionId));
  }
  if (!Array.isArray(entries.value)) {
    return fail(unreadable(StoreMessage.UnknownShape));
  }
  const session = sessionOf(entries.value, sessionId);
  if (!session.ok) {
    return fail(session.failure);
  }
  const order = cut(session.value.order, checkpoint);
  if (!order.ok) {
    return fail(order.failure);
  }
  const places = placesOf(input.options.dirs);
  const kept = order.value.map((id) => session.value.messages.get(id) as StoredMessage);
  const messages = kept.map((message) => JSON.stringify(rewritten(message, places.back)));
  const types = new Map(kept.map((message) => [message.id, message.type]));
  const held = { types, order: order.value };
  return ok({ sessionId, info: infoOf(sessionId, input), messages, held, checkpoint: lastAnswer(types, order.value) });
}
