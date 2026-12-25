import type { AgentRunInput } from "../../../agent/engine.ts";
import { NO_RUN_TOOLS, type RunTools } from "../../../agent/tool-names.ts";
import type { RunFailure } from "../../../core/failure.ts";
import type { JsonValue } from "../../../core/json.ts";
import { fail, ok, type Result } from "../../../core/result.ts";
import { RunField, RunMessage } from "./parent-constants.ts";
import type { ChildTool } from "./protocol.ts";

export interface ToolAnswer {
  readonly ok: boolean;
  readonly text: string;
}

/** The tools of one run as the parent holds them: what the child offers the model, and how a call is carried out. */
export interface RunToolHost {
  readonly tools: readonly ChildTool[];
  readonly runTools: RunTools;
  call(name: string, input: JsonValue, signal: AbortSignal): Promise<ToolAnswer>;
  close(): Promise<void>;
}

export type OpenTools = (input: AgentRunInput) => Promise<Result<RunToolHost, RunFailure>>;

export const openNoTools: OpenTools = async (input) => {
  const servers = input.options.tools.mcp;
  if (!Array.isArray(servers) || servers.length > 0) {
    return fail({ kind: "invalid-config", message: RunMessage.NoServersYet, field: RunField.Mcp });
  }
  return ok({ tools: [], runTools: NO_RUN_TOOLS, call: async () => ({ ok: false, text: RunMessage.ForeignCall }), close: async () => undefined });
};
