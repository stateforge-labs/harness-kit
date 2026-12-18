export const POLICY_RESOLVE_PATH = "/internal/v1/agent-policy/resolve";
export const POLICY_RETRY_AFTER_ERROR_MS = 5000;
export const POLICY_MAX_BODY_BYTES = 1024 * 1024;
export const POLICY_COMMAND_SCAN_CHARS = 65536;
export const POLICY_PATTERN_MAX_CHARS = 512;
export const POLICY_COMPILE_CACHE_MAX = 64;
export const POLICY_TTL_MAX_S = 86400;
export const POLICY_UID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const POLICY_ROUTE_PATTERN = /^\/[A-Za-z0-9._\/-]*$/;
export const POLICY_AGENT_TYPE_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
export const POLICY_DECISION_VALUE_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
export const POLICY_FETCH_REDIRECT = "error";
export const DEFAULT_SUBAGENT_TYPE = "general-purpose";
export const POLICY_SHA256_PATTERN = /^[0-9a-f]{64}$/;
export const POLICY_HASH_ALGORITHM = "sha256";
export const POLICY_HASH_ENCODING = "hex";
export const POLICY_JSON_CONTENT_TYPE = "application/json";
export const HTTP_OK = 200;
export const HTTP_UNAUTHORIZED = 401;
export const MS_PER_SECOND = 1000;

export const PolicyHeader = {
  ContentType: "content-type",
  Caller: "x-eng-internal-caller",
  Authorization: "authorization",
  Uid: "x-eng-uid",
  User: "x-eng-user",
  Groups: "x-eng-groups",
  Locale: "x-eng-locale",
} as const;

export const PolicyClaim = { Project: "project", Role: "role", Domain: "domain" } as const;

export const NativeField = {
  ToolName: "tool_name",
  ToolInput: "tool_input",
  AgentType: "agent_type",
  SubagentType: "subagent_type",
  Model: "model",
  Effort: "effort",
  Prompt: "prompt",
  Command: "command",
} as const;

export const ModelName = { ClaudePrefix: "claude-", Separator: "-" } as const;

export const ToolName = { Agent: "Agent", Task: "Task", Bash: "Bash", McpPrefix: "mcp__", Separator: "__" } as const;

export const RuleId = {
  SpawnType: "spawn-type",
  Model: "model",
  Effort: "effort",
  BriefLength: "brief-length",
  OwnerOk: "owner-ok",
  Domain: "domain",
} as const;

export const PolicyText = {
  Separator: "\n\n",
  Sha: (sha256: string) => `policy sha256: ${sha256}`,
} as const;

export const PolicyMessage = {
  Failed: (reason: string) => `policy service: ${reason}`,
  Status: (status: number) => `HTTP ${status}`,
  BadPattern: (ruleId: string) => `policy: child_agents rule ${ruleId} has a pattern that does not compile; the rule is skipped`,
  PatternTooLong: (ruleId: string) => `policy: child_agents rule ${ruleId} has a pattern longer than the cap; the rule is skipped`,
  Invalid: "response is not a valid policy document",
  TooLarge: "response body is larger than the cap",
  Unknown: "request failed",
} as const;

export const PolicyReply = {
  spawnTypeReason: (role: string, requested: string) => `agent type ${requested} is not allowed for role ${role}`,
  spawnTypeHint: (allowed: readonly string[]) => `Fix: set subagent_type to one of: ${allowed.join(", ")}`,
  modelReason: (role: string, model: string) => `model ${model} is not allowed for role ${role}`,
  modelMissingReason: (role: string) => `no model is set for role ${role}`,
  modelHint: (allowed: readonly string[]) => `Fix: set model to one of: ${allowed.join(", ")}`,
  fieldTypeReason: (role: string, field: string) => `${field} must be a string for role ${role}`,
  fieldTypeHint: (field: string) => `Fix: set ${field} to a string`,
  effortReason: (role: string, effort: string) => `effort ${effort} is not allowed for role ${role}`,
  effortHint: (allowed: readonly string[]) => `Fix: set effort to one of: ${allowed.join(", ")}`,
  briefReason: (role: string, chars: number, max: number) => `the brief is ${chars} characters, over the ${max} allowed for role ${role}`,
  briefHint: (max: number) => `Fix: shorten the brief to at most ${max} characters`,
  ownerReason: (role: string) => `role ${role} needs the owner's approval before an agent of that role runs`,
  ownerHint: (role: string) => `Fix: ask the owner to approve the ${role} agent, then retry the spawn`,
  accountHint: (account: string) => `Fix: run the command with an account that matches ${account}`,
  forbidHint: (forbid: string) => `Fix: remove the part of the command that matches ${forbid}`,
  invalidRuleHint: "Fix: the rule is invalid; ask an admin to correct it",
  domainReason: (tool: string, domain: string, own: string) => `${tool} belongs to the ${domain} domain, not to the ${own} domain`,
  domainHint: (domain: string, route: string) => `Fix: use the ${domain} route ${route} through an agent of that domain`,
} as const;
