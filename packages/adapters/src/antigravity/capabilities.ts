import { CapabilityName, cell, emulated, supported, unsupported, UnsupportedReason, type Capabilities, type Support } from "../core/capability.ts";
import { measuredSupport } from "../core/measurement.ts";
import { ANTIGRAVITY_MEASUREMENTS } from "./measurements.ts";

export const ANTIGRAVITY_BUILTINS_OFF_HOW = "fail-closed PreToolUse hook denies all tools except call_mcp_tool (and finish when outputSchema is set); built-in tools remain listed in init.tools";
export const ANTIGRAVITY_MCP_NONE_HOW = "empty mcp_config.json (mcpServers: {}) disables MCP servers and PreToolUse denies any call_mcp_tool";
export const ANTIGRAVITY_MCP_ALLOWLIST_HOW = "run-scoped 0600 mcp_config.json mounts only requested endpoints with bearer headers and PreToolUse enforces (ServerName, ToolName) allowlists";
export const ANTIGRAVITY_EPHEMERAL_HOW = "agy conversations clean --yes <id> deletes conversations/<id>.db and removes brain/<id>/";

const EMULATED: Partial<Record<CapabilityName, string>> = {
  [CapabilityName.BuiltinToolsOff]: ANTIGRAVITY_BUILTINS_OFF_HOW,
  [CapabilityName.McpNone]: ANTIGRAVITY_MCP_NONE_HOW,
  [CapabilityName.McpAllowlist]: ANTIGRAVITY_MCP_ALLOWLIST_HOW,
  [CapabilityName.Ephemeral]: ANTIGRAVITY_EPHEMERAL_HOW,
};

const sdk = (name: CapabilityName): Support => measuredSupport(ANTIGRAVITY_MEASUREMENTS, name, EMULATED[name]);

export const ANTIGRAVITY_CAPABILITIES: Capabilities = {
  [CapabilityName.Effort]: cell(supported, sdk(CapabilityName.Effort)),
  [CapabilityName.StructuredOutput]: cell(supported, sdk(CapabilityName.StructuredOutput)),
  [CapabilityName.SessionsDelete]: cell(unsupported(UnsupportedReason.NotImplemented)),
  [CapabilityName.Ephemeral]: cell(emulated(ANTIGRAVITY_EPHEMERAL_HOW), sdk(CapabilityName.Ephemeral)),
  [CapabilityName.Cost]: cell(unsupported(UnsupportedReason.HarnessLimit)),
  [CapabilityName.SettingsSources]: cell(unsupported(UnsupportedReason.HarnessLimit), unsupported(UnsupportedReason.HarnessLimit)),
  [CapabilityName.BuiltinToolsOff]: cell(unsupported(UnsupportedReason.NotImplemented), sdk(CapabilityName.BuiltinToolsOff)),
  [CapabilityName.McpNone]: cell(unsupported(UnsupportedReason.NotImplemented), sdk(CapabilityName.McpNone)),
  [CapabilityName.McpAllowlist]: cell(unsupported(UnsupportedReason.EngineLimit), sdk(CapabilityName.McpAllowlist)),
  [CapabilityName.McpStdio]: cell(unsupported(UnsupportedReason.NotImplemented)),
  [CapabilityName.ClosedEnv]: cell(supported, sdk(CapabilityName.ClosedEnv)),
  [CapabilityName.BaseUrl]: cell(supported, sdk(CapabilityName.BaseUrl)),
  [CapabilityName.Resume]: cell(supported, sdk(CapabilityName.Resume)),
  [CapabilityName.ResumeCheckpoint]: cell(unsupported(UnsupportedReason.NotImplemented), unsupported(UnsupportedReason.NotImplemented)),
  [CapabilityName.PerTurnUsage]: cell(supported, sdk(CapabilityName.PerTurnUsage)),
  [CapabilityName.UnknownToolDetection]: cell(unsupported(UnsupportedReason.NotImplemented), sdk(CapabilityName.UnknownToolDetection)),
  [CapabilityName.SessionStore]: cell(unsupported(UnsupportedReason.NotImplemented), sdk(CapabilityName.SessionStore)),
  [CapabilityName.MaxBudget]: cell(unsupported(UnsupportedReason.HarnessLimit), unsupported(UnsupportedReason.HarnessLimit)),
  [CapabilityName.TextDelta]: cell(unsupported(UnsupportedReason.NotImplemented), sdk(CapabilityName.TextDelta)),
  [CapabilityName.ToolEnd]: cell(unsupported(UnsupportedReason.NotImplemented), sdk(CapabilityName.ToolEnd)),
};
