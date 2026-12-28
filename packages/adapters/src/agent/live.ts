import { pieceRedactor, type PieceRedactor } from "../core/redact.ts";
import { ToolOutcome } from "../core/run.ts";
import type { AgentEvent } from "./types.ts";

/** What the facet needs to know of a run to put its pieces of text and its ends of tool calls in order. */
export interface LiveParts {
  readonly secrets: readonly string[];
  readonly redact: (text: string) => string;
  readonly endsCalls: boolean;
}

/** Turns the events of an engine into those of the consumer: `take` for each one, `end` once, before `finished`. */
export interface LiveEvents {
  take(event: AgentEvent): readonly AgentEvent[];
  end(): readonly AgentEvent[];
}

interface Block {
  readonly given: number;
  readonly number: number;
  readonly pieces: PieceRedactor;
  said: string;
}

interface TextBlocks {
  piece(given: number, text: string): readonly AgentEvent[];
  whole(text: string): readonly AgentEvent[];
}

interface ToolCalls {
  started(id: string): readonly AgentEvent[];
  ended(id: string, outcome: ToolOutcome): readonly AgentEvent[];
  rest(): readonly AgentEvent[];
}

function say(block: Block, text: string): readonly AgentEvent[] {
  if (text === "") {
    return [];
  }
  block.said += text;
  return [{ kind: "text-delta", block: block.number, text }];
}

function textBlocks({ secrets, redact }: LiveParts): TextBlocks {
  let count = 0;
  let open: Block | null = null;

  const opened = (given: number): Block => {
    count += 1;
    return { given, number: count, pieces: pieceRedactor(secrets), said: "" };
  };

  return {
    piece(given, text) {
      const block = open !== null && open.given === given ? open : opened(given);
      open = block;
      return say(block, block.pieces.take(text));
    },
    whole(text) {
      const block = open;
      open = null;
      if (block === null) {
        return [];
      }
      const safe = redact(text);
      if (safe.startsWith(block.said)) {
        return say(block, safe.slice(block.said.length));
      }
      return say(opened(block.given), safe);
    },
  };
}

function toolEnd(id: string, outcome: ToolOutcome): AgentEvent {
  return { kind: "tool-end", id, outcome };
}

function toolCalls(endsCalls: boolean): ToolCalls {
  const open = new Set<string>();
  const closed = new Set<string>();
  const early = new Map<string, ToolOutcome>();
  return {
    started(id) {
      if (!endsCalls) {
        return [];
      }
      const outcome = early.get(id);
      early.delete(id);
      if (outcome === undefined) {
        closed.delete(id);
        open.add(id);
        return [];
      }
      closed.add(id);
      return [toolEnd(id, outcome)];
    },
    ended(id, outcome) {
      if (open.delete(id)) {
        closed.add(id);
        return [toolEnd(id, outcome)];
      }
      if (!closed.has(id) && !early.has(id)) {
        early.set(id, outcome);
      }
      return [];
    },
    rest() {
      const left = [...open];
      open.clear();
      return left.map((id) => toolEnd(id, ToolOutcome.Failed));
    },
  };
}

/** Cuts secrets out of pieces, also a secret split over two, makes the pieces of a block its text, and gives each tool call exactly one end. */
export function liveEvents(parts: LiveParts): LiveEvents {
  const blocks = textBlocks(parts);
  const calls = toolCalls(parts.endsCalls);
  return {
    take(event) {
      if (event.kind === "text-delta") {
        return blocks.piece(event.block, event.text);
      }
      if (event.kind === "text") {
        return [...blocks.whole(event.text), event];
      }
      if (event.kind === "tool") {
        return [event, ...calls.started(event.id)];
      }
      if (event.kind === "refused") {
        return [event, ...calls.ended(event.id, ToolOutcome.Refused)];
      }
      if (event.kind === "tool-end") {
        return calls.ended(event.id, event.outcome);
      }
      return [event];
    },
    end: () => calls.rest(),
  };
}
