import type { AgentRunInput } from "../../../agent/engine.ts";
import type { AgentResume, StoreEntry, TranscriptStore } from "../../../agent/types.ts";
import type { RunFailure } from "../../../core/failure.ts";
import { FAILURE_TAIL_BYTES } from "../../../core/engine-constants.ts";
import { tailBytes } from "../../../core/limits.ts";
import { fail, ok, type Result } from "../../../core/result.ts";
import { obj, parseJson, type Row } from "../../../core/rows.ts";
import { lastAnswer, type Held } from "./keeper.ts";
import { RunField } from "./parent-constants.ts";
import { placesOf, rewritten } from "./places.ts";
import { EntryType, PROJECT_KEY, ResumedInfo, SESSION_FORMAT, StoreMessage } from "./stored-constants.ts";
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
  /** The order each head names, as uuids of message entries, oldest head first. */
  readonly heads: readonly (readonly string[])[];
  /** The message of each message entry, by the uuid of the entry. */
  readonly messages: ReadonlyMap<string, StoredMessage>;
}

const unreadable = (reason: string): RunFailure => ({ kind: "store-failed", message: StoreMessage.Unreadable, reason });

const notFound = (sessionId: string): RunFailure => ({ kind: "session-not-found", message: StoreMessage.NotFound, sessionId });

const texts = (value: unknown): value is readonly string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

const fields = (row: Row, count: number): boolean => Object.keys(row).length === count;

const distinct = (values: readonly string[]): boolean => new Set(values).size === values.length;

/** The entries by their uuid, each read once: the same entry twice is one, two texts under one uuid are a fault. */
function rowsOf(entries: readonly StoreEntry[]): Result<ReadonlyMap<string, Row>, RunFailure> {
  const written = new Map<string, string>();
  const rows = new Map<string, Row>();
  for (const entry of entries) {
    const { uuid, json } = obj(entry);
    if (typeof uuid !== "string" || typeof json !== "string") {
      return fail(unreadable(StoreMessage.UnknownShape));
    }
    if (written.has(uuid) && written.get(uuid) !== json) {
      return fail(unreadable(StoreMessage.SameUuid));
    }
    const row = obj(parseJson(json));
    if (row["uuid"] !== uuid) {
      return fail(unreadable(StoreMessage.UnknownShape));
    }
    written.set(uuid, json);
    rows.set(uuid, row);
  }
  return ok(rows);
}

/** The format of the first head that another version wrote, or null. It is asked first, so that the reason says so. */
function otherFormat(rows: ReadonlyMap<string, Row>): number | null {
  const formats = [...rows.values()].filter((row) => row["type"] === EntryType.Head).map((row) => row["format"]);
  return formats.find((format): format is number => typeof format === "number" && format !== SESSION_FORMAT) ?? null;
}

function orderOf(head: Row, sessionId: string): readonly string[] | null {
  const order = head["order"];
  const sound = head["format"] === SESSION_FORMAT && head["session"] === sessionId && fields(head, 5) && texts(order) && distinct(order);
  return sound ? order : null;
}

function sessionOf(entries: readonly StoreEntry[], sessionId: string): Result<Session, RunFailure> {
  const rows = rowsOf(entries);
  if (!rows.ok) {
    return fail(rows.failure);
  }
  const format = otherFormat(rows.value);
  if (format !== null) {
    return fail(unreadable(`${StoreMessage.OtherFormat}: it says ${format}, this version reads ${SESSION_FORMAT}`));
  }
  const heads: (readonly string[])[] = [];
  const messages = new Map<string, StoredMessage>();
  for (const [uuid, row] of rows.value) {
    if (row["type"] === EntryType.Head) {
      const order = orderOf(row, sessionId);
      if (order === null) {
        return fail(unreadable(StoreMessage.BadHead));
      }
      heads.push(order);
      continue;
    }
    const message = row["type"] === EntryType.Message && fields(row, 3) ? storedMessage(row["message"]) : null;
    if (message === null) {
      return fail(unreadable(StoreMessage.UnknownShape));
    }
    messages.set(uuid, message);
  }
  return heads.length === 0 ? fail(unreadable(StoreMessage.NoHead)) : ok({ heads, messages });
}

/** The last head names the session. A checkpoint is looked up in the last head that names it, and the order ends there. */
function orderAt(heads: readonly (readonly string[])[], checkpoint: string | undefined): Result<readonly string[], RunFailure> {
  const head = checkpoint === undefined ? heads.at(-1) : heads.findLast((order) => order.includes(checkpoint));
  if (head === undefined) {
    return fail({ kind: "invalid-config", message: StoreMessage.BadCheckpoint, field: RunField.Checkpoint });
  }
  return ok(checkpoint === undefined ? head : head.slice(0, head.indexOf(checkpoint) + 1));
}

function messagesAt(session: Session, order: readonly string[]): Result<readonly (readonly [string, StoredMessage])[], RunFailure> {
  const found: (readonly [string, StoredMessage])[] = [];
  for (const uuid of order) {
    const message = session.messages.get(uuid);
    if (message === undefined) {
      return fail(unreadable(StoreMessage.Missing));
    }
    found.push([uuid, message]);
  }
  return distinct(found.map(([, message]) => message.id)) ? ok(found) : fail(unreadable(StoreMessage.Twice));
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
  const order = orderAt(session.value.heads, checkpoint);
  if (!order.ok) {
    return fail(order.failure);
  }
  const found = messagesAt(session.value, order.value);
  if (!found.ok) {
    return fail(found.failure);
  }
  const places = placesOf(input.options.dirs);
  const messages = found.value.map(([, message]) => JSON.stringify(rewritten(message, places.back)));
  const stored = found.value.map(([uuid, message]) => [message.id, { uuid, type: message.type }] as const);
  const held = { messages: new Map(stored), order: stored.map(([id]) => id) };
  return ok({ sessionId, info: infoOf(sessionId, input), messages, held, checkpoint: lastAnswer(held) });
}
