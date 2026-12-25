import { toolWord } from "../agent/tool-word.ts";
import type { ToolNaming } from "../core/declared.ts";

/** An agent run of OpenCode names tools as one of Claude does, so that the same instructions work with both. */
export const OPENCODE_TOOL_NAMING: ToolNaming = Object.freeze({ finishingTool: "StructuredOutput", serverPrefix: "mcp__", serverSeparator: "__", toolWord });
