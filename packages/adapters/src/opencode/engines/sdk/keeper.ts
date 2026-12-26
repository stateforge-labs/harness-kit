import { randomUUID } from "node:crypto";

import type { StoreEntry, TranscriptStore } from "../../../agent/types.ts";
import { parseJson } from "../../../core/rows.ts";
import { keptPart } from "./kept-message.ts";
import { joiner, type Piece } from "./pieces.ts";
import { rewritten, type Places } from "./places.ts";
import { EntryType, MessageType, PROJECT_KEY, SESSION_FORMAT, StoreMessage } from "./stored-constants.ts";
import { storedMessage, type StoredMessage } from "./stored-shape.ts";

/** The entry that holds a message as it was last written. */
export interface Stored {
  readonly uuid: string;
  readonly type: MessageType;
}

/** The messages a stored session holds, by message id, and their order. */
export interface Held {
  readonly messages: ReadonlyMap<string, Stored>;
  readonly order: readonly string[];
}

export const NOTHING_HELD: Held = { messages: new Map(), order: [] };

export interface KeeperParts {
  readonly store: TranscriptStore;
  readonly sessionId: string;
  readonly held: Held;
  readonly places: Places;
  redact(text: string): string;
  onStored(checkpoint: string | null): void;
}

/** Writes what the child tells of its session to the consumer's store. */
export interface Keeper {
  record(piece: Piece): string | null;
  saved(order: readonly string[]): void;
  settled(): Promise<string | null>;
  checkpoint(): string | null;
}

/** The checkpoint of a session: the uuid of the entry of its last assistant message. */
export function lastAnswer({ messages, order }: Held): string | null {
  const id = order.findLast((one) => messages.get(one)?.type === MessageType.Assistant);
  return id === undefined ? null : (messages.get(id)?.uuid ?? null);
}

const sameOrder = (one: readonly string[], other: readonly string[]): boolean => one.length === other.length && one.every((id, at) => id === other[at]);

export function keeper(parts: KeeperParts): Keeper {
  const messages = new Map(parts.held.messages);
  const whole = joiner();
  let order = parts.held.order;
  let checkpoint = lastAnswer(parts.held);
  let pending = new Map<string, StoreEntry>();
  let failure: string | null = null;
  let last: Promise<unknown> = Promise.resolve();

  const hidden = (text: string): string => parts.places.away(parts.redact(text));

  const take = (message: StoredMessage): void => {
    const uuid = randomUUID();
    messages.set(message.id, { uuid, type: message.type });
    pending.set(message.id, { uuid, json: JSON.stringify({ type: EntryType.Message, uuid, message }) });
  };

  const headOf = (named: readonly string[]): StoreEntry => {
    const uuid = randomUUID();
    const uuids = named.map((id) => messages.get(id)?.uuid);
    return { uuid, json: JSON.stringify({ type: EntryType.Head, uuid, format: SESSION_FORMAT, session: parts.sessionId, order: uuids }) };
  };

  const drop = (id: string): void => {
    messages.delete(id);
    pending.delete(id);
  };

  const written = async (entries: readonly StoreEntry[], reached: string | null): Promise<void> => {
    if (failure !== null) {
      return;
    }
    await parts.store.append({ projectKey: PROJECT_KEY, sessionId: parts.sessionId }, entries);
    parts.onStored(reached);
  };

  const rejected = (error: unknown): void => {
    failure ??= `${StoreMessage.Rejected}: ${parts.redact(error instanceof Error ? error.message : String(error))}`;
  };

  return {
    record(piece) {
      const text = whole(piece);
      if (text === null) {
        return null;
      }
      const value = parseJson(text) as { readonly id?: unknown } | null;
      if (typeof value?.id !== "string") {
        return StoreMessage.NotWhole;
      }
      const kept = keptPart(value);
      if (kept === null) {
        drop(value.id);
        return null;
      }
      const message = storedMessage(rewritten(kept, hidden));
      if (message === null) {
        return StoreMessage.UnknownShape;
      }
      take(message);
      return null;
    },
    saved(told) {
      const next = told.filter((id) => messages.has(id));
      if (pending.size === 0 && sameOrder(next, order)) {
        return;
      }
      order = next;
      checkpoint = lastAnswer({ messages, order });
      const entries = [...pending.values(), headOf(order)];
      const reached = checkpoint;
      pending = new Map();
      last = last.then(() => written(entries, reached)).then(undefined, rejected);
    },
    settled: () => last.then(() => failure),
    checkpoint: () => checkpoint,
  };
}
