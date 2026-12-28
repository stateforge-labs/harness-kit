import { CapabilityName, cell, SDK_NOT_BUILT, supported, unsupported, UnsupportedReason, type Capabilities, type Support } from "../core/capability.ts";
import { measuredSupport } from "../core/measurement.ts";
import { CLAUDE_MEASUREMENTS } from "./measurements.ts";

const sdk = (name: CapabilityName): Support => measuredSupport(CLAUDE_MEASUREMENTS, name);

export const CLAUDE_CAPABILITIES: Capabilities = {
  [CapabilityName.Effort]: cell(supported, sdk(CapabilityName.Effort)),
  [CapabilityName.StructuredOutput]: cell(supported, sdk(CapabilityName.StructuredOutput)),
  [CapabilityName.SessionsDelete]: cell(unsupported(UnsupportedReason.NotImplemented)),
  [CapabilityName.Ephemeral]: cell(supported, sdk(CapabilityName.Ephemeral)),
  [CapabilityName.Cost]: cell(supported),
  [CapabilityName.SettingsSources]: cell(supported, sdk(CapabilityName.SettingsSources)),
  [CapabilityName.BuiltinToolsOff]: cell(supported, sdk(CapabilityName.BuiltinToolsOff)),
  [CapabilityName.McpNone]: cell(supported, sdk(CapabilityName.McpNone)),
  [CapabilityName.McpAllowlist]: cell(supported, sdk(CapabilityName.McpAllowlist)),
  [CapabilityName.McpStdio]: cell(supported),
  [CapabilityName.ClosedEnv]: cell(supported, sdk(CapabilityName.ClosedEnv)),
  [CapabilityName.BaseUrl]: cell(supported, sdk(CapabilityName.BaseUrl)),
  [CapabilityName.Resume]: cell(SDK_NOT_BUILT, sdk(CapabilityName.Resume)),
  [CapabilityName.ResumeCheckpoint]: cell(SDK_NOT_BUILT, sdk(CapabilityName.ResumeCheckpoint)),
  [CapabilityName.PerTurnUsage]: cell(SDK_NOT_BUILT, sdk(CapabilityName.PerTurnUsage)),
  [CapabilityName.UnknownToolDetection]: cell(SDK_NOT_BUILT, sdk(CapabilityName.UnknownToolDetection)),
  [CapabilityName.SessionStore]: cell(SDK_NOT_BUILT, sdk(CapabilityName.SessionStore)),
  [CapabilityName.MaxBudget]: cell(SDK_NOT_BUILT, sdk(CapabilityName.MaxBudget)),
  [CapabilityName.TextDelta]: cell(SDK_NOT_BUILT, sdk(CapabilityName.TextDelta)),
  [CapabilityName.ToolEnd]: cell(SDK_NOT_BUILT, sdk(CapabilityName.ToolEnd)),
};
