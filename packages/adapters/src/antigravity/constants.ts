export const AntigravityCli = {
  Binary: "agy",
  Print: "--print",
  OutputFormat: "--output-format",
  InputFormat: "--input-format",
  Model: "--model",
  Effort: "--effort",
  Agent: "--agent",
  JsonSchema: "--json-schema",
  DangerouslySkipPermissions: "--dangerously-skip-permissions",
  Sandbox: "--sandbox",
  Mode: "--mode",
  NoServer: "--no-server",
  Server: "--server",
  Conversation: "--conversation",
  Conversations: "conversations",
  Clean: "clean",
  Yes: "--yes",
  Continue: "--continue",
  Settings: "--settings",
  AddDir: "--add-dir",
  DisableSlashCommands: "--disable-slash-commands",
  PrintTimeout: "--print-timeout",
  LogFile: "--log-file",
  Version: "--version",
  FormatText: "text",
  FormatJson: "json",
  FormatStreamJson: "stream-json",
} as const;

export const AntigravityStreamEventName = {
  Init: "init",
  StepUpdate: "step_update",
  Result: "result",
  User: "user",
} as const;

export const AntigravityStepTypeName = {
  UserInput: "user_input",
  AgentResponse: "agent_response",
  Tool: "tool",
  Checkpoint: "checkpoint",
  SystemMessage: "system_message",
  Finish: "finish",
} as const;

export const AntigravityStepStateName = {
  Active: "ACTIVE",
  Done: "DONE",
  Error: "ERROR",
} as const;

export const AntigravityResultStatusName = {
  Success: "SUCCESS",
  Error: "ERROR",
  Canceled: "CANCELED",
  Interrupted: "INTERRUPTED",
  Invalid: "INVALID",
  Waiting: "WAITING",
  Running: "RUNNING",
} as const;

export const AntigravityEffortName = {
  None: "none",
  Low: "low",
  Medium: "medium",
  High: "high",
  XHigh: "xhigh",
  Max: "max",
} as const;

export const AntigravityModeName = {
  AcceptEdits: "accept-edits",
  Auto: "auto",
  Plan: "plan",
} as const;

export const AntigravityJson = {
  Event: "event",
  Init: "init",
  StepUpdate: "step_update",
  Result: "result",
  Message: "message",
  Content: "content",
  ConversationId: "conversation_id",
  Cwd: "cwd",
  Tools: "tools",
  PermissionMode: "permission_mode",
  Model: "model",
  Agent: "agent",
  JsonSchema: "json_schema",
  StepIndex: "step_index",
  State: "state",
  StepType: "step_type",
  ToolName: "tool_name",
  TextDelta: "text_delta",
  DurationSeconds: "duration_seconds",
  Usage: "usage",
  ToolInfo: "tool_info",
  SubagentInfo: "subagent_info",
  Name: "name",
  Parameters: "parameters",
  Output: "output",
  Error: "error",
  Type: "type",
  Status: "status",
  Response: "response",
  NumTurns: "num_turns",
  StructuredOutput: "structured_output",
  InputTokens: "input_tokens",
  OutputTokens: "output_tokens",
  ThinkingTokens: "thinking_tokens",
  CacheReadTokens: "cache_read_tokens",
  TotalTokens: "total_tokens",
} as const;

export const AntigravityMcpKey = {
  Servers: "mcpServers",
  ServerUrl: "serverUrl",
  Headers: "headers",
  Authorization: "Authorization",
  BearerPrefix: "Bearer ",
  Command: "command",
  Args: "args",
  Env: "env",
  Disabled: "disabled",
} as const;

export const AntigravityMcpCallArg = {
  ServerName: "ServerName",
  ToolName: "ToolName",
  Arguments: "Arguments",
} as const;

export const AntigravityFinishingTool = "finish";

export const AntigravityDir = {
  Cli: "antigravity-cli",
  Config: "config",
  Brain: "brain",
  Conversations: "conversations",
} as const;

export const AntigravityFile = {
  Settings: "settings.json",
  Hooks: "hooks.json",
  McpConfig: "mcp_config.json",
  HookScript: "hook-fwd.sh",
  ConversationExt: ".db",
} as const;

export const AntigravityProvider = {
  Gemini: "gemini",
} as const;

export const AntigravityCloudSelector = {
  Adc: "adc",
} as const;

export const AntigravitySettingKey = {
  ModelProvider: "modelProvider",
} as const;

export const AntigravityTargetField = {
  CommandLine: "CommandLine",
  Path: "Path",
  AbsolutePath: "AbsolutePath",
  TargetFile: "TargetFile",
  Query: "query",
} as const;

export const AntigravityMatch = {
  NoSession: /conversation "[^"]*" not found/i,
} as const;

export const AntigravityRefusal = {
  BuiltinsOff: "builtin-tools-off",
  McpOff: "mcp-disabled",
  UnknownTool: "unknown-tool",
  NotAllowed: "tool-not-allowed",
  HookBroken: "hook-broken",
} as const;

export const AntigravityMessage = {
  BuiltinsOff: "built-in tools are disabled for this run",
  McpOff: "MCP tools are disabled for this run",
  UnknownServer: "MCP server is not configured for this run",
  UnknownTool: "MCP tool is not allowed for this run",
  BearerMissing: "the closed environment carries no value for an endpoint bearer",
  StoreFailed: "the transcript store rejected a write",
  InvalidSessionId: "the session identifier is invalid",
  SessionNotFound: "the session to resume was not found",
  StopHookBroken: "the last Stop hook check of the agent run broke, so the run does not count as done",
  MaxTurns: "the agent run stopped at the turn limit",
} as const;

export const AntigravityPolicy = {
  RetrievedAt: "2026-12-29",
  Quotes: [
    {
      text: "Antigravity uses a unified authentication layer across Antigravity App, Antigravity Mobile, Antigravity CLI, and Antigravity for IDEs, so signing in on one local surface shares your credentials across your local environment.",
      source: "https://antigravity.google/docs/install.md",
    },
    {
      text: "The CLI reads the credential only from GEMINI_API_KEY in the environment, and does not load .env files.",
      source: "https://antigravity.google/docs/install.md",
    },
    {
      text: "For headless enterprise environments and automated terminal workflows, Antigravity CLI supports Google Cloud Application Default Credentials (ADC): enable ADC by setting AGY_ADC_AUTH=true.",
      source: "https://antigravity.google/docs/install.md",
    },
    {
      text: "Personal Google Accounts (such as @gmail.com addresses) can use Google Antigravity on any individual plan, including the free tier (business plans such as Gemini Team plans and Google Workspace pay-as-you-go require a work account).",
      source: "https://antigravity.google/docs/faq.md",
    },
  ],
} as const;
