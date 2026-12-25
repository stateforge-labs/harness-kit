import { serverPrefixOf, type RunTools } from "../agent/tool-names.ts";
import { toolWord } from "../agent/tool-word.ts";
import type { ToolNaming } from "../core/declared.ts";

/** The word the program makes of a server or tool name: it replaces every other character. */
export const claudeToolWord: (name: string) => string = toolWord;

export const CLAUDE_TOOL_NAMING: ToolNaming = Object.freeze({ finishingTool: "StructuredOutput", serverPrefix: "mcp__", serverSeparator: "__", toolWord: claudeToolWord });

/** The name the program gives a server as a whole, as in its permission lists. */
export const claudeServerName = (server: string): string => `${CLAUDE_TOOL_NAMING.serverPrefix}${claudeToolWord(server)}`;

export function claudeRunTools(servers: readonly string[]): RunTools {
  return { servers: servers.map((server) => serverPrefixOf(server, CLAUDE_TOOL_NAMING)), finishingTool: CLAUDE_TOOL_NAMING.finishingTool };
}
