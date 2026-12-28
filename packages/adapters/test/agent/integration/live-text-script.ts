// One text of a model in pieces, whose last pieces wait until the reader has seen the first.
import { messagesTextStream } from "../../../src/testing/index.ts";
import type { AgentEvent } from "../../../src/agent/types.ts";

const LAST_FRAMES = 4;

export interface LiveScript {
  readonly script: readonly unknown[];
  readonly text: string;
  readonly saw: (event: AgentEvent) => void;
}

/** The answer holds `secret` split over two pieces. An engine that keeps the pieces back until the message is whole never ends. */
export function liveScript(secret: string): LiveScript {
  const half = Math.floor(secret.length / 2);
  const pieces = ["the key is ", secret.slice(0, half), secret.slice(half), " and no more"];
  let open: () => void = () => {};
  const seen = new Promise<void>((resolve) => (open = resolve));
  const frames = messagesTextStream(pieces);
  return {
    script: [...frames.slice(0, -LAST_FRAMES), () => seen, ...frames.slice(-LAST_FRAMES)],
    text: "the key is [redacted] and no more",
    saw: (event) => (event.kind === "text-delta" ? open() : undefined),
  };
}

/** The pieces of a run joined. */
export const joinedPieces = (events: readonly AgentEvent[]): string => events.flatMap((event) => (event.kind === "text-delta" ? [event.text] : [])).join("");

/** The outcomes of the calls of a run, in the order of their starts; a call without an end gives "none". */
export const outcomesOf = (events: readonly AgentEvent[]): string[] => {
  const ends = new Map(events.flatMap((event) => (event.kind === "tool-end" ? [[event.id, event.outcome] as const] : [])));
  return events.flatMap((event) => (event.kind === "tool" ? [ends.get(event.id) ?? "none"] : []));
};
