import { ToolSetting } from "../core/policy.ts";
import type { PlanNotesInput } from "../driver/port.ts";

export const AntigravityPlanNote = {
  GlobalConfigIsolated: "antigravity-global-config-isolated-by-home",
  WorkspaceCustomizationsLoad: "antigravity-workspace-customizations-still-load",
} as const;

export function antigravityPlanNotes({ settings }: PlanNotesInput): readonly string[] {
  return settings === ToolSetting.None
    ? [AntigravityPlanNote.GlobalConfigIsolated, AntigravityPlanNote.WorkspaceCustomizationsLoad]
    : [AntigravityPlanNote.GlobalConfigIsolated];
}
