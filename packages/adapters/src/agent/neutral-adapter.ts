import type { HarnessAdapter } from "@stateforge-labs/harness-hooks";
import { toolNameOf, type RunTools } from "./tool-names.ts";

/** The adapter whose decoded tool carries its own name and its server. */
export function neutralAdapter(adapter: HarnessAdapter, tools: RunTools): HarnessAdapter {
  return {
    ...adapter,
    decode(raw) {
      const decoded = adapter.decode(raw);
      const tool = decoded.event?.tool;
      if (!decoded.event || !tool) return decoded;
      return { ...decoded, event: { ...decoded.event, tool: { ...tool, ...toolNameOf(tool.name, tools) } } };
    },
    common(raw) {
      const common = adapter.common(raw);
      const name = common.tool_name;
      return typeof name === "string" ? { ...common, tool_name: toolNameOf(name, tools).name } : common;
    },
  };
}
