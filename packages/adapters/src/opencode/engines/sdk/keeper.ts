import type { StoreEntry, TranscriptStore } from "../../../agent/types.ts";
import { parseJson } from "../../../core/rows.ts";
import { keptPart } from "./kept-message.ts";
import { joiner, type Piece } from "./pieces.ts";
import { rewritten, type Places } from "./places.ts";
import { MessageType, PROJECT_KEY, SESSION_FORMAT, StoreMessage } from "./stored-constants.ts";
import { storedMessage, type StoredMessage } from "./stored-shape.ts";

/** The messages a stored session holds, by id, and the order the head last named. */
export interface Held {
  readonly types: ReadonlyMap<string, MessageType>;
  readonly order: readonly string[];
}

export const NOTHING_HELD: Held = { types: new Map(), order: [] };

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

export function lastAnswer(types: ReadonlyMap<string, MessageType>, order: readonly string[]): string | null {
  return order.findLast((id) => types.get(id) === MessageType.Assistant) ?? null;
}

const sameOrder = (one: readonly string[], other: readonly string[]): boolean => one.length === other.length && one.every((id, at) => id === other[at]);

export function keeper(parts: KeeperParts): Keeper {
  const types = new Map(parts.held.types);
  const whole = joiner();
  let order = parts.held.order;
  let checkpoint = lastAnswer(types, order);
  let pending = new Map<string, StoreEntry>();
  let failure: string | null = null;
  let last: Promise<unknown> = Promise.resolve();

  const hidden = (text: string): string => parts.places.away(parts.redact(text));

  const take = (message: StoredMessage): void => {
    types.set(message.id, message.type);
    pending.set(message.id, { uuid: message.id, json: JSON.stringify(message) });
  };

  const drop = (id: string): void => {
    types.delete(id);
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
      const next = told.filter((id) => types.has(id));
      if (pending.size === 0 && sameOrder(next, order)) {
        return;
      }
      order = next;
      checkpoint = lastAnswer(types, order);
      const head = { uuid: parts.sessionId, json: JSON.stringify({ format: SESSION_FORMAT, session: parts.sessionId, order }) };
      const entries = [...pending.values(), head];
      const reached = checkpoint;
      pending = new Map();
      last = last.then(() => written(entries, reached)).then(undefined, rejected);
    },
    settled: () => last.then(() => failure),
    checkpoint: () => checkpoint,
  };
}
