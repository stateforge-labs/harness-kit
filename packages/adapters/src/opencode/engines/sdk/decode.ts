import { Harness } from "@stateforge-labs/harness-hooks";
import { isFinishingTool, toolNameOf, type RunTools } from "../../../agent/tool-names.ts";
import type { AgentEvent, AgentOutput, TurnUsage } from "../../../agent/types.ts";
import type { JsonObject } from "../../../core/json.ts";
import { obj, str, type Row } from "../../../core/rows.ts";
import { toolClass, toolTarget } from "../../../tools.ts";
import { RefusedReason, StepEvent } from "./parent-constants.ts";

export interface Decoder {
  feed(event: string, data: JsonObject): readonly AgentEvent[];
  output(): AgentOutput;
}

export interface DecoderInput {
  readonly redact: (text: string) => string;
  readonly runTools: RunTools;
  readonly own: ReadonlySet<string>;
}

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const text = (value: unknown): string => str(value) ?? "";

function usageOf(turn: number, model: string | null, tokens: Row): TurnUsage {
  const cache = obj(tokens["cache"]);
  const output = count(tokens["output"]) + count(tokens["reasoning"]);
  return { turn, model, input: count(tokens["input"]), cacheWrite: count(cache["write"]), cacheRead: count(cache["read"]), output };
}

function spentTokens(tokens: Row): boolean {
  const entry = usageOf(0, null, tokens);
  return entry.input + entry.output + entry.cacheRead + entry.cacheWrite > 0;
}

/** Reads the events of the library. A turn is one model message that gave something; an answer made in the child gives nothing and spends nothing. */
export function decoder(input: DecoderInput): Decoder {
  const turns = new Map<string, number>();
  const models = new Map<string, string>();
  const texts = new Map<string, string>();
  const names = new Map<string, string>();
  const usage: TurnUsage[] = [];
  let answer = "";
  let block = 0;
  let model: string | null = null;

  const turnOf = (message: string, out: AgentEvent[]): number => {
    const known = turns.get(message);
    if (known !== undefined) {
      return known;
    }
    const turn = turns.size + 1;
    turns.set(message, turn);
    out.push({ kind: "turn", n: turn });
    return turn;
  };

  const counted = (entry: TurnUsage, out: AgentEvent[]): void => {
    usage.push(entry);
    out.push({ kind: "usage", ...entry });
  };

  const called = (row: Row, out: AgentEvent[]): void => {
    const id = text(row["id"]);
    const raw = names.get(id);
    if (raw === undefined || isFinishingTool(raw, input.runTools)) {
      return;
    }
    const { name, server } = toolNameOf(raw, input.runTools);
    const owner = server === null ? {} : { server };
    out.push({ kind: "tool", id, name, class: toolClass(Harness.OpenCode, raw), target: toolTarget(Harness.OpenCode, raw, obj(row["input"])), ...owner });
    if (!input.own.has(raw)) {
      out.push({ kind: "refused", id, tool: name, source: "unknown-tool", reason: RefusedReason.UnknownTool, text: null, ...owner });
    }
  };

  return {
    feed(event, data) {
      const out: AgentEvent[] = [];
      const row = data as Row;
      const message = text(row["assistantMessageID"]);
      if (event === StepEvent.Started || event === StepEvent.Text) {
        block += 1;
      }
      if (event === StepEvent.Started) {
        models.set(message, text(obj(row["model"])["id"]));
      } else if (event === StepEvent.InputStarted) {
        names.set(text(row["id"]), text(row["name"]));
      } else if (event === StepEvent.Called) {
        turnOf(message, out);
        called(row, out);
      } else if (event === StepEvent.TextDelta && text(row["delta"]) !== "") {
        out.push({ kind: "text-delta", block, text: text(row["delta"]) });
      } else if (event === StepEvent.Text && text(row["text"]) !== "") {
        turnOf(message, out);
        const said = input.redact(text(row["text"]));
        texts.set(message, `${texts.get(message) ?? ""}${said}`);
        out.push({ kind: "text", text: said });
      } else if (event === StepEvent.Ended && (turns.has(message) || spentTokens(obj(row["tokens"])))) {
        const turn = turnOf(message, out);
        model = models.get(message) ?? model;
        answer = texts.get(message) ?? "";
        counted(usageOf(turn, models.get(message) ?? null, obj(row["tokens"])), out);
      } else if (event === StepEvent.Compacted) {
        out.push({ kind: "compacted" });
        counted(usageOf(turns.size, str(obj(row["model"])["id"]), obj(row["tokens"])), out);
      }
      return out;
    },
    output: () => ({ text: answer, output: null, sessionId: null, checkpoint: null, turns: turns.size, usage, model }),
  };
}
