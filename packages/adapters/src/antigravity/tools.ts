import { AntigravityTool } from "@stateforge-labs/harness-hooks";
import { ToolClass } from "../constants.ts";
import { toolNames, type ToolFacts } from "../core/harness-facts.ts";
import { str, type Row } from "../core/rows.ts";
import { AntigravityTargetField } from "./constants.ts";

const names = toolNames([
  [AntigravityTool.RunCommand, "run_command"],
  [AntigravityTool.ReadFile, "read_file"],
  [AntigravityTool.ViewFile, "read_file"],
  [AntigravityTool.WriteFile, "write_file"],
  [AntigravityTool.WriteToFile, "write_file"],
  [AntigravityTool.EditFile, "edit_file"],
  [AntigravityTool.SearchWeb, "web_search"],
  ["invoke_subagent", "spawn_agent", ToolClass.Other],
]);

export function antigravityToolClass(name: string): ToolClass {
  return names.classOf(name);
}

export function antigravityToolTarget(input: Row): string | null {
  return (
    str(input[AntigravityTargetField.CommandLine]) ??
    str(input[AntigravityTargetField.Path]) ??
    str(input[AntigravityTargetField.AbsolutePath]) ??
    str(input[AntigravityTargetField.TargetFile]) ??
    str(input[AntigravityTargetField.Query])
  );
}

export const ANTIGRAVITY_TOOLS: ToolFacts = {
  nameOf: names.nameOf,
  classOf: antigravityToolClass,
  targetOf: antigravityToolTarget,
};
