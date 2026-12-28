import { CapabilityName, cell, emulated, supported, unmeasuredSupport, unsupported, UnsupportedReason, type Capabilities, type Support } from "../core/capability.ts";
import { measuredSupport } from "../core/measurement.ts";
import { HookPoint } from "../agent/constants.ts";
import { OPENCODE_MEASURED, OpenCodeToolsOffLeftovers } from "./constants.ts";
import { OPENCODE_MEASUREMENTS } from "./measurements.ts";

export const OPENCODE_TOOLS_OFF_HOW = `permissions deny rules in OPENCODE_CONFIG_CONTENT hide read, edit, glob, grep, shell, subagent, webfetch, websearch, execute and question; the model still lists ${OpenCodeToolsOffLeftovers.join(", ")} (${OPENCODE_MEASURED}); whether those leftovers can run is untested`;
export const OPENCODE_SETTINGS_SKIP_HOW = `an empty OPENCODE_CONFIG_DIR replaces the global config directory and OPENCODE_DISABLE_PROJECT_CONFIG and OPENCODE_DISABLE_CLAUDE_CODE are set; an AGENTS.md marker in the global config was not obeyed, global plugins untested, auth stays in the data directory (${OPENCODE_MEASURED})`;
export const OPENCODE_EPHEMERAL_HOW = `every run leaves a session; session delete --standalone removes it in about 0.24 s after the run (${OPENCODE_MEASURED})`;

export const OPENCODE_BUILTINS_OFF = emulated(OPENCODE_TOOLS_OFF_HOW);
export const OPENCODE_MCP_NONE = unmeasuredSupport("does a deny on the MCP resource tools plus an empty config directory leave no MCP server tool callable in a headless run?");
export const OPENCODE_SETTINGS_SKIP = emulated(OPENCODE_SETTINGS_SKIP_HOW);
export const OPENCODE_EPHEMERAL = emulated(OPENCODE_EPHEMERAL_HOW);
export const OPENCODE_CLOSED_ENV = unmeasuredSupport("does a closed environment keep an OpenCode headless run working?");
export const OPENCODE_BASE_URL = unmeasuredSupport("which config key points an OpenCode run at another base url?");
export const AGENT_UNMEASURED = "has this harness been measured for the agent facet?";
export const OPENCODE_SDK_UNMEASURED = unmeasuredSupport(AGENT_UNMEASURED);
const sdk = (name: CapabilityName): Support => measuredSupport(OPENCODE_MEASUREMENTS, name);

export const OPENCODE_CAPABILITIES: Capabilities = {
  [CapabilityName.Effort]: cell(unmeasuredSupport("2.2.6 documents provider/model#variant in --model; is there an effort flag?"), sdk(CapabilityName.Effort)),
  [CapabilityName.StructuredOutput]: cell(unsupported(UnsupportedReason.NotImplemented), sdk(CapabilityName.StructuredOutput)),
  [CapabilityName.SessionsDelete]: cell(unsupported(UnsupportedReason.NotImplemented)),
  [CapabilityName.Ephemeral]: cell(OPENCODE_EPHEMERAL, sdk(CapabilityName.Ephemeral)),
  [CapabilityName.Cost]: cell(supported),
  [CapabilityName.SettingsSources]: cell(OPENCODE_SETTINGS_SKIP, sdk(CapabilityName.SettingsSources)),
  [CapabilityName.BuiltinToolsOff]: cell(OPENCODE_BUILTINS_OFF, sdk(CapabilityName.BuiltinToolsOff)),
  [CapabilityName.McpNone]: cell(OPENCODE_MCP_NONE, sdk(CapabilityName.McpNone)),
  [CapabilityName.McpAllowlist]: cell(unsupported(UnsupportedReason.EngineLimit), sdk(CapabilityName.McpAllowlist)),
  [CapabilityName.McpStdio]: cell(unsupported(UnsupportedReason.NotImplemented)),
  [CapabilityName.ClosedEnv]: cell(OPENCODE_CLOSED_ENV, sdk(CapabilityName.ClosedEnv)),
  [CapabilityName.BaseUrl]: cell(OPENCODE_BASE_URL, sdk(CapabilityName.BaseUrl)),
  [CapabilityName.Resume]: cell(unmeasuredSupport(AGENT_UNMEASURED), sdk(CapabilityName.Resume)),
  [CapabilityName.ResumeCheckpoint]: cell(unmeasuredSupport(AGENT_UNMEASURED), sdk(CapabilityName.ResumeCheckpoint)),
  [CapabilityName.PerTurnUsage]: cell(unmeasuredSupport(AGENT_UNMEASURED), sdk(CapabilityName.PerTurnUsage)),
  [CapabilityName.UnknownToolDetection]: cell(unmeasuredSupport(AGENT_UNMEASURED), sdk(CapabilityName.UnknownToolDetection)),
  [CapabilityName.SessionStore]: cell(unmeasuredSupport(AGENT_UNMEASURED), sdk(CapabilityName.SessionStore)),
  [CapabilityName.MaxBudget]: cell(unsupported(UnsupportedReason.NotImplemented)),
  [CapabilityName.TextDelta]: cell(unsupported(UnsupportedReason.NotImplemented), sdk(CapabilityName.TextDelta)),
  [CapabilityName.ToolEnd]: cell(unsupported(UnsupportedReason.NotImplemented), sdk(CapabilityName.ToolEnd)),
};

export const OPENCODE_HOOK_SUPPORT: Readonly<Record<HookPoint, Support>> = {
  [HookPoint.PreTool]: measuredSupport(OPENCODE_MEASUREMENTS, HookPoint.PreTool),
  [HookPoint.PostTool]: measuredSupport(OPENCODE_MEASUREMENTS, HookPoint.PostTool),
  [HookPoint.PromptSubmit]: measuredSupport(OPENCODE_MEASUREMENTS, HookPoint.PromptSubmit),
  [HookPoint.Stop]: measuredSupport(OPENCODE_MEASUREMENTS, HookPoint.Stop),
  [HookPoint.SessionStart]: measuredSupport(OPENCODE_MEASUREMENTS, HookPoint.SessionStart),
};
