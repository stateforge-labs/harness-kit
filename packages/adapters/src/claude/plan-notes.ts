import { CredentialMode } from "../core/credential-plan.ts";
import { ToolSetting } from "../core/policy.ts";
import type { PlanNotesInput } from "../driver/port.ts";

export const ClaudePlanNote = {
  SettingsMayOverride: "claude-user-settings-may-override-credentials",
  ApiKeyHelperUnmeasured: "claude-apikeyhelper-interaction-unmeasured",
} as const;

const KEYED_MODES: readonly string[] = [CredentialMode.ApiKey, CredentialMode.Cloud];

export function claudePlanNotes({ mode, settings }: PlanNotesInput): readonly string[] {
  const userSettingsOpen = settings !== ToolSetting.None && KEYED_MODES.includes(mode);
  return userSettingsOpen ? [ClaudePlanNote.SettingsMayOverride, ClaudePlanNote.ApiKeyHelperUnmeasured] : [];
}
