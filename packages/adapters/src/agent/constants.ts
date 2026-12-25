import { unmeasuredSupport, unsupported, UnsupportedReason, type Support } from "../core/capability.ts";

export const AgentEventKind = { Recovered: "recovered" } as const;

export const AgentTree = { Gone: "gone", Unconfirmed: "unconfirmed" } as const;
export type AgentTree = (typeof AgentTree)[keyof typeof AgentTree];

export const HookPoint = { PreTool: "pre-tool", PostTool: "post-tool", Stop: "stop", SessionStart: "session-start", PromptSubmit: "prompt-submit" } as const;
export type HookPoint = (typeof HookPoint)[keyof typeof HookPoint];

/** What every engine says for the ends that have the same name everywhere. */
export const EndMessage = {
  MaxTurns: "the agent run stopped at the turn limit",
  AuthRejected: "the agent run was rejected as unauthorised",
  NoStructured: "the agent run produced no structured output",
  NoCredit: "the model account has no credit",
  LimitReached: "the model account reached a limit",
  Overloaded: "the model API is overloaded",
} as const;

/** The reason of every refusal made because the hooks broke. It never carries the text of the error. */
export const HOOK_BROKEN = "hook-broken";

export const AgentWhy = {
  CliEngine: "agent-runs-use-the-sdk-engine",
  NeedsClosedEnv: "agent-env-must-be-closed",
  NeedsBaseUrl: "agent-credential-needs-base-url",
  NeedsEndpointList: "agent-mcp-must-be-an-endpoint-list",
} as const;

export const AgentMessage = {
  EngineUnavailable: "no agent engine is registered for this harness",
  CliEngine: "agent runs use the sdk engine",
  NeedsClosedEnv: "an agent run needs a closed environment",
  NeedsBaseUrl: "an agent credential needs a base url",
  NeedsEndpointList: "an agent run needs its MCP endpoints as a list",
  AllowNeedsBuiltinsOff: "an MCP allow list is enforced only with built-in tools off",
  BadOptions: "the agent options are not an object",
  BadStart: "the agent start is not an object",
  BadDir: "an agent directory must be an absolute path",
  MissingDir: "an agent directory does not exist",
  BadMaxTurns: "maxTurns must be a positive integer",
  BadTimeout: "a timeout must be a positive integer number of milliseconds",
  BadText: "this field must be a string",
  BadSchema: "the output schema must be a JSON object",
  BadResume: "the resume session id must be a non-empty string",
  BadCheckpoint: "the resume checkpoint must be a non-empty string",
  BadRecoveryPrompt: "the recovery prompt must be a non-empty string",
  BadStore: "the transcript store needs append, load and listSubkeys",
  BadHooks: "the hook target needs a pipeline",
  OlderHooks: "the hook pipeline cannot report layer faults: use the harness-hooks version that this package pins",
  ServerClash: "two MCP servers would share a tool name",
  AllowClash: "two entries of one MCP allow list would be the same tool",
  ServerUnreadable: "the harness would read the name of this MCP server as a shorter one: rename it or list its tools",
  DenyClash: "a denied MCP tool would be the same tool as an allowed one",
  BadMcpLimit: "the MCP output limit must be a positive integer",
  BadBudget: "the spending budget must be a positive number of US dollars",
  NoHarnessOptions: "this harness takes no special options",
  BadHarnessOptions: "the special options do not fit the schema of this harness",
  Cancelled: "the agent run was cancelled",
  TimedOut: "the agent run exceeded its time limit",
  IdleTimedOut: "the agent run produced no event within its idle limit",
  InternalError: "the agent run failed internally",
} as const;

export const AgentField = {
  Options: "options",
  Start: "start",
  Env: "env",
  BaseUrl: "credential.baseUrl",
  Mcp: "tools.mcp",
  Builtins: "tools.builtins",
  Cwd: "dirs.cwd",
  Home: "dirs.home",
  ConfigDir: "dirs.configDir",
  TmpDir: "dirs.tmpDir",
  TimeoutMs: "timeoutMs",
  IdleTimeoutMs: "idleTimeoutMs",
  MaxTurns: "maxTurns",
  Instructions: "instructions",
  Prompt: "prompt",
  OutputSchema: "outputSchema",
  ResumeSession: "resume.sessionId",
  ResumeCheckpoint: "resume.checkpoint",
  RecoveryPrompt: "resume.recoveryPrompt",
  Store: "store",
  Hooks: "hooks",
  McpOutputTokens: "limits.mcpOutputTokens",
  MaxBudgetUsd: "limits.maxBudgetUsd",
  HarnessOptions: "harnessOptions",
} as const;

export const AbortReason = {
  Cancelled: "cancelled",
  Timeout: "timeout",
  Idle: "idle",
  Aborted: "aborted",
} as const;
export type AbortReason = (typeof AbortReason)[keyof typeof AbortReason];

export const BEARER_SLOT = "AGENT_MCP_BEARER_";
export const AGENT_MODE = "api-key";
export const RECOVERY_RUN_SUFFIX = "-recovery";
export const SCRUB_DEPTH = 64;
export const SESSION_NOT_FOUND = "session-not-found";
export const NO_SOURCE: Readonly<Record<string, string>> = Object.freeze({});

export const AgentLabel = {
  Facet: "agent",
  Run: "agent run",
} as const;

export function allHookPoints(support: Support): Readonly<Record<HookPoint, Support>> {
  return {
    [HookPoint.PreTool]: support,
    [HookPoint.PostTool]: support,
    [HookPoint.Stop]: support,
    [HookPoint.SessionStart]: support,
    [HookPoint.PromptSubmit]: support,
  };
}

/** For a harness with hooks that nobody has measured yet. */
export const HOOK_SUPPORT_UNKNOWN: Readonly<Record<HookPoint, Support>> = allHookPoints(unmeasuredSupport("have this harness's hook points been measured under its SDK?"));

/** For a driver that declares no hooks: a run that asks for them is refused. */
export const HOOK_SUPPORT_NONE: Readonly<Record<HookPoint, Support>> = allHookPoints(unsupported(UnsupportedReason.HarnessLimit));
