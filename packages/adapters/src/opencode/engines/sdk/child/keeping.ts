import { Message } from "../constants.ts";
import { piecesOf } from "../pieces.ts";
import type { KeptMessage } from "../protocol.ts";

export type SessionMessage = Readonly<Record<string, unknown>>;

const idOf = (message: SessionMessage): string => String(message["id"]);

export interface KeepingParts {
  read(): Promise<readonly SessionMessage[]>;
  readonly restored: readonly SessionMessage[];
  tell(message: KeptMessage): void;
}

/** Tells the parent what is new in the session since the last time. Saves never overlap. */
export function keeping(parts: KeepingParts): () => Promise<void> {
  const told = new Map(parts.restored.map((message) => [idOf(message), JSON.stringify(message)]));
  let last: Promise<unknown> = Promise.resolve();

  const tellMessage = (message: SessionMessage): void => {
    const id = idOf(message);
    const whole = JSON.stringify(message);
    if (told.get(id) === whole) {
      return;
    }
    for (const piece of piecesOf(whole)) {
      parts.tell({ type: Message.Record, ...piece });
    }
    told.set(id, whole);
  };

  const once = async (): Promise<void> => {
    const messages = await parts.read();
    messages.forEach(tellMessage);
    parts.tell({ type: Message.Saved, order: messages.map(idOf) });
  };

  return () => {
    const next = last.then(once);
    last = next.then(undefined, () => undefined);
    return next;
  };
}
