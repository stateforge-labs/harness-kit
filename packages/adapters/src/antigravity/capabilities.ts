import { CapabilityName, cell, supported, unmeasuredSupport, unsupported, UnsupportedReason, type Capabilities } from "../core/capability.ts";

export const ANTIGRAVITY_CLOSED_ENV_Q = "does a closed environment with GEMINI_API_KEY, HOME and PATH keep a headless agy run working?";
export const ANTIGRAVITY_SETTINGS_SOURCES_Q = "does --settings suppress global ~/.gemini/config hooks and rules?";
export const ANTIGRAVITY_PER_TURN_USAGE_Q = "do per-step usage counters exclude cache reads and match cumulative result usage?";
export const ANTIGRAVITY_UNKNOWN_TOOL_Q = "can an unknown tool invocation be distinguished from built-in and MCP tools in stream-json?";

export const ANTIGRAVITY_CAPABILITIES: Capabilities = {
  [CapabilityName.Effort]: cell(supported),
  [CapabilityName.StructuredOutput]: cell(supported, supported),
  [CapabilityName.SessionsDelete]: cell(unsupported(UnsupportedReason.NotImplemented)),
  [CapabilityName.Ephemeral]: cell(unsupported(UnsupportedReason.NotImplemented)),
  [CapabilityName.Cost]: cell(unsupported(UnsupportedReason.HarnessLimit)),
  [CapabilityName.SettingsSources]: cell(unmeasuredSupport(ANTIGRAVITY_SETTINGS_SOURCES_Q), unmeasuredSupport(ANTIGRAVITY_SETTINGS_SOURCES_Q)),
  [CapabilityName.BuiltinToolsOff]: cell(unsupported(UnsupportedReason.NotImplemented), unsupported(UnsupportedReason.NotImplemented)),
  [CapabilityName.McpNone]: cell(unsupported(UnsupportedReason.NotImplemented), unsupported(UnsupportedReason.NotImplemented)),
  [CapabilityName.McpAllowlist]: cell(unsupported(UnsupportedReason.EngineLimit), unsupported(UnsupportedReason.EngineLimit)),
  [CapabilityName.McpStdio]: cell(unsupported(UnsupportedReason.NotImplemented)),
  [CapabilityName.ClosedEnv]: cell(unmeasuredSupport(ANTIGRAVITY_CLOSED_ENV_Q), unmeasuredSupport(ANTIGRAVITY_CLOSED_ENV_Q)),
  [CapabilityName.BaseUrl]: cell(supported, supported),
  [CapabilityName.Resume]: cell(supported, supported),
  [CapabilityName.ResumeCheckpoint]: cell(unsupported(UnsupportedReason.NotImplemented), unsupported(UnsupportedReason.NotImplemented)),
  [CapabilityName.PerTurnUsage]: cell(unmeasuredSupport(ANTIGRAVITY_PER_TURN_USAGE_Q), unmeasuredSupport(ANTIGRAVITY_PER_TURN_USAGE_Q)),
  [CapabilityName.UnknownToolDetection]: cell(unmeasuredSupport(ANTIGRAVITY_UNKNOWN_TOOL_Q), unmeasuredSupport(ANTIGRAVITY_UNKNOWN_TOOL_Q)),
  [CapabilityName.SessionStore]: cell(unsupported(UnsupportedReason.NotImplemented), unsupported(UnsupportedReason.NotImplemented)),
  [CapabilityName.MaxBudget]: cell(unsupported(UnsupportedReason.NotImplemented), unsupported(UnsupportedReason.NotImplemented)),
  [CapabilityName.TextDelta]: cell(unsupported(UnsupportedReason.NotImplemented), supported),
  [CapabilityName.ToolEnd]: cell(unsupported(UnsupportedReason.NotImplemented), supported),
};
