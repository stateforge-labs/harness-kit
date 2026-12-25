// What a decoded tool call carries beside its name: the arguments, and no server, because a hook payload names none.
import { describe, expect, test } from "bun:test";
import { adapters, type HarnessAdapter, type ToolRef } from "../src/index.ts";

const adapter = (id: string): HarnessAdapter => {
  const found = adapters.get(id);
  if (!found) throw new Error(`no adapter ${id}`);
  return found;
};

const toolOf = (harness: string, raw: Record<string, unknown>): ToolRef | undefined => adapter(harness).decode(raw).event?.tool;

const ARGUMENTS = { command: "pwd", nested: { list: [1, 2] } };

const CASES: readonly (readonly [string, string, Record<string, unknown>])[] = [
  ["claude", "a Claude call", { hook_event_name: "PreToolUse", tool_name: "mcp__docs__search", tool_use_id: "c1", tool_input: ARGUMENTS }],
  ["claude", "a Claude permission request", { hook_event_name: "PermissionRequest", tool_name: "mcp__docs__search", tool_input: ARGUMENTS }],
  ["codex", "a Codex call", { hook_event_name: "PreToolUse", tool_name: "mcp__docs__search", tool_use_id: "c1", tool_input: ARGUMENTS }],
  ["opencode", "an OpenCode call", { hook_event_name: "tool.execute.before", tool: "docs_search", id: "c1", input: ARGUMENTS }],
  ["opencode", "an OpenCode result", { hook_event_name: "tool.execute.after", tool: "docs_search", id: "c1", input: ARGUMENTS }],
];

describe("the tool of a decoded event", () => {
  for (const [harness, name, raw] of CASES) {
    test(`${name} carries its arguments unchanged and no server`, () => {
      const tool = toolOf(harness, raw);
      expect(tool?.input).toEqual(ARGUMENTS);
      expect(tool?.server).toBeNull();
      expect(tool?.name).toBe(String(raw["tool_name"] ?? raw["tool"]));
    });
  }

  test("a call without arguments carries null", () => {
    expect(toolOf("claude", { hook_event_name: "PreToolUse", tool_name: "Bash" })).toMatchObject({ input: null, server: null });
  });
});
