import { EnvVar } from "../env.ts";

export const OpenCodeProviderEnv: Readonly<Record<string, string>> = {
  anthropic: EnvVar.AnthropicApiKey,
  openai: EnvVar.OpenAiApiKey,
  azure: EnvVar.AzureOpenAiApiKey,
  opencode: EnvVar.OpenCodeApiKey,
  "amazon-bedrock": EnvVar.AwsBearerTokenBedrock,
};

export const OpenCodeDir = {
  Data: "opencode",
  Database: "opencode.db",
  Cache: "opencode",
  Models: "models.json",
} as const;

export const OpenCodeRecord = {
  Part: "part",
  Message: "message",
} as const;

export const OpenCodeField = {
  Id: "id",
  Type: "type",
  Text: "text",
  Synthetic: "synthetic",
  Ignored: "ignored",
  Tool: "tool",
  State: "state",
  Input: "input",
  Status: "status",
  Time: "time",
  Start: "start",
  Created: "created",
  Completed: "completed",
  Role: "role",
  Summary: "summary",
  Mode: "mode",
  ProviderId: "providerID",
  ModelId: "modelID",
  Model: "model",
  TimeUpdated: "time_updated",
  Title: "title",
  Data: "data",
  Tokens: "tokens",
  Models: "models",
  Limit: "limit",
  Context: "context",
  Output: "output",
  Cache: "cache",
  Read: "read",
  Write: "write",
} as const;

export const OpenCodePartType = {
  Text: "text",
  Tool: "tool",
  StepStart: "step-start",
  StepFinish: "step-finish",
  Reasoning: "reasoning",
} as const;

export const OpenCodeKind = {
  Text: "text",
  Tool: "tool",
  Other: "other",
} as const;

export type OpenCodeKind = (typeof OpenCodeKind)[keyof typeof OpenCodeKind];

export const OpenCodeStatus = {
  Completed: "completed",
  Error: "error",
  Pending: "pending",
  Running: "running",
} as const;

export const OpenCodeRoleName = {
  User: "user",
  Assistant: "assistant",
} as const;

export const OpenCodeModeName = {
  Build: "build",
  Compaction: "compaction",
} as const;

export const OpenCodeSql = {
  RootSession:
    "SELECT id FROM session WHERE directory = ? AND parent_id IS NULL AND time_archived IS NULL ORDER BY time_updated DESC LIMIT 1",
  SessionTitle: "SELECT title FROM session WHERE id = ?",
  MessagesSince: "SELECT id, time_updated, data FROM message WHERE session_id = ? AND time_updated > ? ORDER BY time_created DESC LIMIT ?",
  RecentMessages: "SELECT id, time_updated, data FROM message WHERE session_id = ? ORDER BY time_created DESC LIMIT ?",
  PartsOf: "SELECT data FROM part WHERE message_id = ? ORDER BY time_created ASC",
  RecentParts:
    "SELECT p.data FROM part AS p JOIN (SELECT id FROM message WHERE session_id = ? ORDER BY time_created DESC LIMIT ?) AS newest ON newest.id = p.message_id ORDER BY p.time_created ASC",
} as const;

export const OpenCodeCli = {
  Prompt: "--prompt",
  Binary: "opencode",
  Run: "run",
  Format: "--format",
  FormatJson: "json",
  Title: "--title",
  Model: "-m",
  Session: "session",
  List: "list",
  Delete: "delete",
  Export: "export",
  Standalone: "--standalone",
  StaticTitle: "headless",
  TitleSeparator: "-",
  Version: "--version",
  Help: "--help",
} as const;

export const OpenCodeCleanup = {
  SettleMs: 3_000,
  CommandTimeoutMs: 30_000,
} as const;

export const OpenCodeExport = {
  CommandTimeoutMs: 30_000,
  ModelSeparator: "/",
} as const;

export const OpenCodeStreamField = {
  Type: "type",
  SessionId: "sessionID",
  Part: "part",
  Text: "text",
  Cost: "cost",
  Error: "error",
  Tokens: "tokens",
  Input: "input",
  Output: "output",
  Reasoning: "reasoning",
  Cache: "cache",
  Read: "read",
  Write: "write",
} as const;

export const OpenCodeExportField = {
  Messages: "messages",
  Type: "type",
  Model: "model",
  Id: "id",
  ProviderId: "providerID",
} as const;

export const OpenCodeStreamType = {
  StepStart: "step_start",
  StepFinish: "step_finish",
  Text: "text",
  Error: "error",
} as const;

export const OpenCodePermissionField = {
  List: "permissions",
  Action: "action",
  Resource: "resource",
  Effect: "effect",
  Allow: "allow",
  Deny: "deny",
  Any: "*",
  ToolSeparator: "_",
} as const;

export const OpenCodeMcpField = {
  Mcp: "mcp",
  Servers: "servers",
  Type: "type",
  Local: "local",
  Command: "command",
  Environment: "environment",
} as const;

export const OpenCodeBuiltinActions: readonly string[] = [
  "read",
  "edit",
  "glob",
  "grep",
  "shell",
  "subagent",
  "skill",
  "question",
  "webfetch",
  "websearch",
  "experimental_image_generate",
  "external_directory",
  "execute",
];

export const OpenCodeMcpActions: readonly string[] = ["opencode_list_mcp_resources", "opencode_read_mcp_resource"];

export const OpenCodeEnvName = {
  ConfigDir: "OPENCODE_CONFIG_DIR",
  DisableProjectConfig: "OPENCODE_DISABLE_PROJECT_CONFIG",
  DisableClaudeCode: "OPENCODE_DISABLE_CLAUDE_CODE",
} as const;

export const OPENCODE_ENV_ON = "1";

export const OpenCodeMessage = {
  StandaloneMissing: "this opencode build does not offer --standalone",
  Aborted: "the run was aborted",
  ScratchFailed: "a run directory could not be created",
} as const;

export const OPENCODE_CONFIG_DIR_PLACEHOLDER = "{config-dir}";

export const OPENCODE_MEASURED = "opencode v2.2.6, 2026-11-09";

export const OpenCodeToolsOffLeftovers: readonly string[] = [
  "skill",
  "experimental_image_generate",
  "opencode_models",
  "opencode_session_move",
  "opencode_session_rename",
  "opencode_worktree_create",
  "opencode_worktree_list",
];

export const OpenCodeAuthFile = {
  Auth: "auth.json",
} as const;

export const OpenCodeErrorField = {
  Message: "message",
} as const;
