import { ClaudeTool } from "@stateforge-labs/harness-hooks";
import { ToolField, type ToolClass } from "../constants.ts";
import { toolNames, type ToolFacts } from "../core/harness-facts.ts";
import type { Row } from "../core/rows.ts";
import { firstText } from "../core/tools.ts";

const LEGACY_BASH = "bash";

const names = toolNames([
  [ClaudeTool.Bash, "run_command"],
  [LEGACY_BASH, "run_command"],
  [ClaudeTool.Read, "read_file"],
  [ClaudeTool.Grep, "search_files"],
  [ClaudeTool.Glob, "list_files"],
  [ClaudeTool.LS, "list_files"],
  [ClaudeTool.Edit, "edit_file"],
  [ClaudeTool.Write, "write_file"],
  [ClaudeTool.MultiEdit, "edit_file"],
  [ClaudeTool.NotebookEdit, "edit_file"],
  [ClaudeTool.WebFetch, "web_fetch"],
  [ClaudeTool.WebSearch, "web_search"],
  [ClaudeTool.Agent, "spawn_agent"],
  [ClaudeTool.Task, "spawn_agent"],
]);

const TARGET_KEYS = [ToolField.FilePath, ToolField.NotebookPath, ToolField.Path, ToolField.Pattern] as const;

export function claudeToolClass(name: string): ToolClass {
  return names.classOf(name);
}

export function claudeToolTarget(input: Row): string | null {
  return firstText(input, TARGET_KEYS);
}

export const CLAUDE_TOOLS: ToolFacts = { nameOf: names.nameOf, classOf: claudeToolClass, targetOf: claudeToolTarget };
