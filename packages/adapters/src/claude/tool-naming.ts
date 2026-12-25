import { serverPrefixOf, type RunTools } from "../agent/tool-names.ts";
import type { ToolNaming } from "../core/declared.ts";

const WORD_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-";
const OTHER_CHAR = "_";

/** The word the program makes of a server or tool name: it replaces every other character. */
export function claudeToolWord(name: string): string {
  return name
    .split("")
    .map((char) => (WORD_CHARS.includes(char) ? char : OTHER_CHAR))
    .join("");
}

export const CLAUDE_TOOL_NAMING: ToolNaming = Object.freeze({ finishingTool: "StructuredOutput", serverPrefix: "mcp__", serverSeparator: "__", toolWord: claudeToolWord });

/** The name the program gives a server as a whole, as in its permission lists. */
export const claudeServerName = (server: string): string => `${CLAUDE_TOOL_NAMING.serverPrefix}${claudeToolWord(server)}`;

export function claudeRunTools(servers: readonly string[]): RunTools {
  return { servers: servers.map((server) => serverPrefixOf(server, CLAUDE_TOOL_NAMING)), finishingTool: CLAUDE_TOOL_NAMING.finishingTool };
}
