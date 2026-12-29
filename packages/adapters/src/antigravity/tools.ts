import { AntigravityTool } from "@stateforge-labs/harness-hooks";
import { ToolClass } from "../constants.ts";
import type { ToolFacts } from "../core/harness-facts.ts";
import { str, type Row } from "../core/rows.ts";
import { AntigravityTargetField } from "./constants.ts";

const CLASSES: ReadonlyMap<string, ToolClass> = new Map<string, ToolClass>([
  [AntigravityTool.RunCommand, ToolClass.Shell],
  [AntigravityTool.ReadFile, ToolClass.Read],
  [AntigravityTool.ViewFile, ToolClass.Read],
  [AntigravityTool.WriteFile, ToolClass.Edit],
  [AntigravityTool.WriteToFile, ToolClass.Edit],
  [AntigravityTool.EditFile, ToolClass.Edit],
  [AntigravityTool.SearchWeb, ToolClass.Web],
]);

export function antigravityToolClass(name: string): ToolClass {
  return CLASSES.get(name) ?? ToolClass.Other;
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
  classOf: antigravityToolClass,
  targetOf: antigravityToolTarget,
};
