import { serverPrefixOf, type RunTools } from "../agent/tool-names.ts";
import { toolWord } from "../agent/tool-word.ts";
import type { ToolNaming } from "../core/declared.ts";
import { AntigravityFinishingTool } from "./constants.ts";

export const antigravityToolWord: (name: string) => string = toolWord;

export const ANTIGRAVITY_TOOL_NAMING: ToolNaming = Object.freeze({
  finishingTool: AntigravityFinishingTool,
  serverPrefix: "mcp__",
  serverSeparator: "__",
  toolWord: antigravityToolWord,
});

export function antigravityRunTools(servers: readonly string[]): RunTools {
  return {
    servers: servers.map((server) => serverPrefixOf(server, ANTIGRAVITY_TOOL_NAMING)),
    finishingTool: ANTIGRAVITY_TOOL_NAMING.finishingTool,
  };
}
