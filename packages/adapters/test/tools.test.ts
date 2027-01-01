import { describe, expect, test } from "bun:test";
import { Harness } from "@stateforge-labs/harness-hooks";
import { ANTIGRAVITY_TOOLS } from "../src/antigravity/tools.ts";
import { CLAUDE_TOOLS } from "../src/claude/tools.ts";
import { CODEX_TOOLS } from "../src/codex/tools.ts";
import { ToolClass } from "../src/constants.ts";
import { OPENCODE_TOOLS } from "../src/opencode/tools.ts";
import { toolClass, toolTarget } from "../src/tools.ts";

describe("common tool names", () => {
  test("native aliases resolve to the same operation across harnesses", () => {
    for (const [facts, native, common] of [
      [CLAUDE_TOOLS, "Bash", "run_command"],
      [OPENCODE_TOOLS, "bash", "run_command"],
      [CODEX_TOOLS, "exec_command", "run_command"],
      [ANTIGRAVITY_TOOLS, "run_command", "run_command"],
      [ANTIGRAVITY_TOOLS, "view_file", "read_file"],
      [CLAUDE_TOOLS, "Grep", "search_files"],
      [OPENCODE_TOOLS, "glob", "list_files"],
      [CLAUDE_TOOLS, "MultiEdit", "edit_file"],
      [ANTIGRAVITY_TOOLS, "write_to_file", "write_file"],
      [CODEX_TOOLS, "apply_patch", "apply_patch"],
      [OPENCODE_TOOLS, "patch", "apply_patch"],
      [ANTIGRAVITY_TOOLS, "search_web", "web_search"],
      [OPENCODE_TOOLS, "webfetch", "web_fetch"],
      [CLAUDE_TOOLS, "Agent", "spawn_agent"],
      [CODEX_TOOLS, "collaborationspawn_agent", "spawn_agent"],
      [ANTIGRAVITY_TOOLS, "invoke_subagent", "spawn_agent"],
    ] as const) expect(facts.nameOf(native)).toBe(common);
  });

  test("keeps historical classes and declines ambiguous or unknown names", () => {
    expect(CODEX_TOOLS.nameOf("Bash")).toBe("run_command");
    expect(CODEX_TOOLS.classOf("Bash")).toBe(ToolClass.Other);
    expect(ANTIGRAVITY_TOOLS.classOf("invoke_subagent")).toBe(ToolClass.Other);
    expect(OPENCODE_TOOLS.classOf("codesearch")).toBe(ToolClass.Web);
    expect(CODEX_TOOLS.nameOf("exec")).toBeNull();
    expect(OPENCODE_TOOLS.nameOf("execute")).toBeNull();
    for (const facts of [CLAUDE_TOOLS, OPENCODE_TOOLS, CODEX_TOOLS, ANTIGRAVITY_TOOLS]) {
      for (const name of ["constructor", "mcp__example__read", "BASH", "exec_command({cmd: 'ls'})"]) expect(facts.nameOf(name)).toBeNull();
    }
  });
});

describe("toolClass dispatcher", () => {
  test("routes each harness to its classifier", () => {
    expect(toolClass(Harness.Claude, "Bash")).toBe(ToolClass.Shell);
    expect(toolClass(Harness.Claude, "Read")).toBe(ToolClass.Read);
    expect(toolClass(Harness.OpenCode, "shell")).toBe(ToolClass.Shell);
    expect(toolClass(Harness.OpenCode, "write")).toBe(ToolClass.Edit);
    expect(toolClass(Harness.Codex, "apply_patch")).toBe(ToolClass.Edit);
    expect(toolClass(Harness.Codex, "exec")).toBe(ToolClass.Other);
  });
});

describe("toolTarget dispatcher", () => {
  test("routes each harness to its target reader", () => {
    expect(toolTarget(Harness.Claude, "Read", { file_path: "a.md" })).toBe("a.md");
    expect(toolTarget(Harness.OpenCode, "read", { filePath: "b.md" })).toBe("b.md");
    expect(toolTarget(Harness.Codex, "exec", { cmd: "ls" })).toBeNull();
  });
});
