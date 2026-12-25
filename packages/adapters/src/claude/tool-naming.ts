import type { RunTools, ServerPrefix } from "../agent/tool-names.ts";
import type { ToolNaming } from "../core/declared.ts";

export const CLAUDE_TOOL_NAMING: ToolNaming = Object.freeze({ finishingTool: "StructuredOutput", serverPrefix: "mcp__", serverSeparator: "__" });

const WORD_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-";
const OTHER_CHAR = "_";

/** The word the program makes of a server or tool name: it replaces every other character. */
export function claudeToolWord(name: string): string {
  return name
    .split("")
    .map((char) => (WORD_CHARS.includes(char) ? char : OTHER_CHAR))
    .join("");
}

/** The name the program gives a server as a whole, as in its permission lists. */
export const claudeServerName = (server: string): string => `${CLAUDE_TOOL_NAMING.serverPrefix}${claudeToolWord(server)}`;

const prefixOf = (server: string): ServerPrefix => ({ server, prefix: `${claudeServerName(server)}${CLAUDE_TOOL_NAMING.serverSeparator}` });

export function claudeRunTools(servers: readonly string[]): RunTools {
  return { servers: servers.map(prefixOf), finishingTool: CLAUDE_TOOL_NAMING.finishingTool };
}
