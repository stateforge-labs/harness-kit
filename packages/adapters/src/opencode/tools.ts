import { OpenCodeTool } from "@stateforge-labs/harness-hooks";
import { ToolClass, ToolField } from "../constants.ts";
import { toolNames, type ToolFacts } from "../core/harness-facts.ts";
import type { Row } from "../core/rows.ts";
import { firstText } from "../core/tools.ts";

export const OpenCodeLegacyTool = { Bash: "bash" } as const;

export const OpenCodeInferredTool = {
  ApplyPatch: "apply_patch",
  CodeSearch: "codesearch",
  Glob: "glob",
  Grep: "grep",
  List: "list",
} as const;

const names = toolNames([
  [OpenCodeTool.Shell, "run_command"],
  [OpenCodeLegacyTool.Bash, "run_command"],
  [OpenCodeTool.Read, "read_file"],
  [OpenCodeInferredTool.Grep, "search_files"],
  [OpenCodeInferredTool.Glob, "list_files"],
  [OpenCodeInferredTool.List, "list_files"],
  [OpenCodeTool.Edit, "edit_file"],
  [OpenCodeTool.Write, "write_file"],
  [OpenCodeTool.Patch, "apply_patch"],
  [OpenCodeInferredTool.ApplyPatch, "apply_patch"],
  [OpenCodeTool.WebFetch, "web_fetch"],
  [OpenCodeTool.WebSearch, "web_search"],
  [OpenCodeInferredTool.CodeSearch, null, ToolClass.Web],
  [OpenCodeTool.Subagent, "spawn_agent"],
]);

const TARGET_KEYS = [ToolField.FilePathCamel, ToolField.FilePath, ToolField.Path, ToolField.Pattern] as const;

export function opencodeToolClass(name: string): ToolClass {
  return names.classOf(name);
}

export function opencodeToolTarget(input: Row): string | null {
  return firstText(input, TARGET_KEYS);
}

export const OPENCODE_TOOLS: ToolFacts = { nameOf: names.nameOf, classOf: opencodeToolClass, targetOf: opencodeToolTarget };
