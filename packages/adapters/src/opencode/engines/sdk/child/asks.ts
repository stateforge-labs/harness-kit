import { ChildMessage as Text } from "../constants.ts";
import type { AnswerMessage } from "../protocol.ts";

/** The calls that wait for the answer of the parent. */
export interface Asks {
  wait(signal: AbortSignal, send: (ask: number) => void): Promise<{ readonly content: string }>;
  answer(message: AnswerMessage): void;
}

interface Waiting {
  readonly signal: AbortSignal;
  readonly stopped: () => void;
  readonly resolve: (result: { readonly content: string }) => void;
  readonly reject: (error: Error) => void;
}

export function asks(): Asks {
  const waiting = new Map<number, Waiting>();
  let count = 0;

  const take = (ask: number): Waiting | undefined => {
    const found = waiting.get(ask);
    waiting.delete(ask);
    found?.signal.removeEventListener("abort", found.stopped);
    return found;
  };

  const stop = (ask: number): void => take(ask)?.reject(new Error(Text.Unanswered));

  return {
    wait(signal, send) {
      count += 1;
      const ask = count;
      const stopped = (): void => stop(ask);
      return new Promise((resolve, reject) => {
        waiting.set(ask, { signal, stopped, resolve, reject });
        signal.addEventListener("abort", stopped, { once: true });
        send(ask);
      });
    },
    answer(message) {
      const found = take(message.ask);
      if (message.ok) {
        found?.resolve({ content: message.text });
      } else {
        found?.reject(new Error(message.text));
      }
    },
  };
}
