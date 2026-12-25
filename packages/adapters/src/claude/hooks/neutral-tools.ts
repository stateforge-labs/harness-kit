import type { HarnessAdapter } from "@stateforge-labs/harness-hooks";
import { isFinishingTool, toolNameOf, type RunTools } from "../../agent/tool-names.ts";
import { HookField } from "./constants.ts";

type Payload = Record<string, unknown>;

const isPayload = (value: unknown): value is Payload => typeof value === "object" && value !== null && !Array.isArray(value);

const toolOfCall = (call: unknown): unknown => (isPayload(call) ? call[HookField.ToolName] : undefined);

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

/** The payload without the finishing tool, or null when nothing but the finishing tool is in it. */
export function withoutFinishingTool(input: Payload, tools: RunTools): Payload | null {
  if (isFinishingTool(input[HookField.ToolName], tools)) return null;
  const calls = input[HookField.ToolCalls];
  if (!Array.isArray(calls)) return input;
  const others = calls.filter((call: unknown) => !isFinishingTool(toolOfCall(call), tools));
  if (others.length === calls.length) return input;
  return others.length === 0 ? null : { ...input, [HookField.ToolCalls]: others };
}
