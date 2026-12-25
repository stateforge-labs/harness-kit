import { ChildMessage as Text, Part } from "../constants.ts";
import type { AnswerMessage, AnswerPart } from "../protocol.ts";
import type { LibraryContent, ToolOutcome } from "./library.ts";

/** The calls that wait for the answer of the parent. */
export interface Asks {
  wait(signal: AbortSignal, send: (ask: number) => void, cancel: (ask: number) => void): Promise<ToolOutcome>;
  answer(message: AnswerMessage): void;
}

interface Waiting {
  readonly signal: AbortSignal;
  readonly stopped: () => void;
  readonly resolve: (result: ToolOutcome) => void;
  readonly reject: (error: Error) => void;
}

function contentOf(part: AnswerPart): LibraryContent {
  return part.type === Part.Text ? { type: Part.Text, text: part.text } : { type: Part.File, uri: `data:${part.mime};base64,${part.data}`, mime: part.mime };
}

const textOf = (part: AnswerPart): string => (part.type === Part.Text ? part.text : "");

export function asks(): Asks {
  const waiting = new Map<number, Waiting>();
  let count = 0;

  const take = (ask: number): Waiting | undefined => {
    const found = waiting.get(ask);
    waiting.delete(ask);
    found?.signal.removeEventListener("abort", found.stopped);
    return found;
  };

  const stop = (ask: number, cancel: (ask: number) => void): void => {
    const found = take(ask);
    if (found !== undefined) {
      cancel(ask);
      found.reject(new Error(Text.Unanswered));
    }
  };

  return {
    wait(signal, send, cancel) {
      count += 1;
      const ask = count;
      const stopped = (): void => stop(ask, cancel);
      return new Promise((resolve, reject) => {
        waiting.set(ask, { signal, stopped, resolve, reject });
        signal.addEventListener("abort", stopped, { once: true });
        send(ask);
      });
    },
    answer(message) {
      const found = take(message.ask);
      if (message.ok) {
        found?.resolve({ content: message.content.map(contentOf), metadata: { truncated: false } });
      } else {
        found?.reject(new Error(message.content.map(textOf).join("\n")));
      }
    },
  };
}
