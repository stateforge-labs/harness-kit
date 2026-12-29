import { AntigravityTool } from "@stateforge-labs/harness-hooks";
import { obj, str, type Row } from "../core/rows.ts";
import { AntigravityMcpCallArg } from "./constants.ts";

export interface AntigravityMcpCall {
  readonly server: string;
  readonly tool: string;
  readonly args: Row;
}

export function extractAntigravityMcpCall(name: string, rawArgs: unknown): AntigravityMcpCall | null {
  if (name !== AntigravityTool.CallMcpTool) {
    return null;
  }
  const params = obj(rawArgs);
  const server = str(params[AntigravityMcpCallArg.ServerName]);
  const tool = str(params[AntigravityMcpCallArg.ToolName]);
  if (server === null || tool === null) {
    return null;
  }
  return { server, tool, args: obj(params[AntigravityMcpCallArg.Arguments]) };
}
