import type { AgentRunInput } from "../../../agent/engine.ts";
import type { RunTools } from "../../../agent/tool-names.ts";
import type { RunFailure } from "../../../core/failure.ts";
import type { JsonValue } from "../../../core/json.ts";
import type { Result } from "../../../core/result.ts";
import type { AnswerPart, ChildTool } from "./protocol.ts";

/** A tool result as the child may hand it to the library. */
export interface ToolAnswer {
  readonly ok: boolean;
  readonly content: readonly AnswerPart[];
}

/** The tools of one run as the parent holds them: what the child offers the model, and how a call is carried out. */
export interface RunToolHost {
  readonly tools: readonly ChildTool[];
  readonly runTools: RunTools;
  call(name: string, input: JsonValue, signal: AbortSignal): Promise<ToolAnswer>;
  close(): Promise<void>;
}

export type OpenTools = (input: AgentRunInput, signal: AbortSignal) => Promise<Result<RunToolHost, RunFailure>>;
