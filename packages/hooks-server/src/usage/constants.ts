export const USAGE_PATH = "/internal/v1/agent-usage";

export const UsageHeader = {
  ContentType: "content-type",
  Caller: "x-eng-internal-caller",
  Authorization: "authorization",
  IdempotencyKey: "idempotency-key",
} as const;

export const CONTENT_TYPE_JSON = "application/json";

export const UsageKind = { Agent: "agent", Decision: "decision" } as const;
export type UsageKindName = (typeof UsageKind)[keyof typeof UsageKind];

export const SUCCESS_MIN_STATUS = 200;
export const SUCCESS_MAX_STATUS = 299;
export const UNAUTHORIZED_STATUS = 401;
export const REQUEST_TIMEOUT_STATUS = 408;
export const TOO_MANY_REQUESTS_STATUS = 429;
export const SERVER_ERROR_STATUS = 500;

export const HTTP_POST = "POST";
export const REDIRECT_MODE = "manual";
export const CLOSED_REASON = "closed or unreachable";
export const RETRIES_EXHAUSTED_REASON = "retries exhausted";

export const DEFAULT_BACKOFF_BASE_MS = 200;
export const BACKOFF_EXPONENT_BASE = 2;
export const MAX_BACKOFF_MS = 30000;
export const JITTER_FRACTION = 0.25;
export const RETRY_AFTER_HEADER = "retry-after";
export const RETRY_AFTER_PATTERN = /^\d+(\.\d+)?$/;
export const MAX_RETRY_AFTER_MS = 30000;
export const TRAILING_SLASHES = /\/+$/;

export const NAME_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const PROJECT_PATTERN = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._:-]*(\/[A-Za-z0-9][A-Za-z0-9._:-]*)?$/;
export const PROJECT_MAX_CHARS = 200;
export const EFFORT_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
export const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

export const MIN_COUNT = 1;
export const MAX_COUNT = 1_000_000_000;
export const MAX_FLUSH_MS = 3_600_000;
export const MIN_RETRIES = 0;

export const MAX_EMITTED_AGENTS = 2000;
export const KEY_SEPARATOR = "|";

export const SESSION_DIGEST_ALGORITHM = "sha256";
export const DIGEST_ENCODING = "hex";

export const AGENT_TOOL_NAME = "Agent";

export const PayloadKey = {
  SessionId: "session_id",
  ToolName: "tool_name",
  ToolUseId: "tool_use_id",
  ToolInput: "tool_input",
  ToolResponse: "tool_response",
  AgentId: "agent_id",
  AgentType: "agent_type",
} as const;

export const InputKey = {
  Model: "model",
  SubagentType: "subagent_type",
} as const;

export const ResponseKey = {
  AgentId: "agentId",
  ResolvedModel: "resolvedModel",
  TotalDurationMs: "totalDurationMs",
  TotalToolUseCount: "totalToolUseCount",
  TotalTokens: "totalTokens",
} as const;

export const ClaimKey = {
  Role: "role",
  Project: "project",
  Domain: "domain",
} as const;
