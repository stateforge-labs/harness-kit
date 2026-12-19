export const HOOK_OP = "hook";
/** The request line limit of op `hook` (the other ops keep 64 KiB). */
export const HOOK_LINE_LIMIT_BYTES = 8 * 1024 * 1024;
export const HOOK_BODY_LIMIT_BYTES = 8 * 1024 * 1024;
export const HARNESS_PATTERN = /^[a-z0-9-]{1,32}$/;
export const CLAIM_HEADER_PATTERN = /^x-hook-[a-z0-9-]{1,40}$/;
/** The JSON key order of a request puts `op` first, so the long-line limit is decided from the start of the line. */
export const HOOK_OP_PREFIX_PATTERN = /"op"\s*:\s*"hook"/;

export const HookReason = {
  NotLoggedIn: "not_logged_in",
  RefreshFailed: "refresh_failed",
  InsecureUrl: "insecure_url",
  Unreachable: "upstream_unreachable",
  Timeout: "timeout",
  BadRequest: "bad_request",
} as const;

export const STATUS_UNAUTHORIZED = 401;
export const STATUS_FORBIDDEN = 403;
export const STATUS_OK = 200;
export const TIMEOUT_ERROR_NAME = "TimeoutError";
/** The reasons that mean "there is no token to send": the relay shows the login notice for these. */
export const LOGIN_REASONS: ReadonlySet<string> = new Set([HookReason.NotLoggedIn, HookReason.RefreshFailed, HookReason.InsecureUrl]);

export const RELAY = {
  Host: "127.0.0.1",
  PortMin: 1024,
  PortMax: 65_535,
  KeyFileName: "relay.key",
  KeyHeader: "x-harness-hooks-key",
  KeyPattern: /^[0-9a-f]{64}\n?$/,
  UnsafeModeBits: 0o077,
  PathPattern: /^\/hook\/([a-z0-9-]{1,32})$/,
  Method: "POST",
  BodyLimitBytes: 8 * 1024 * 1024,
  RequestTimeoutMs: 30_000,
  PeerCheckOff: "off",
  ProcTcp: "/proc/net/tcp",
  ProcTcp6: "/proc/net/tcp6",
  JsonType: "application/json",
} as const;

export const RelayState = {
  Listening: "listening",
  NotConfigured: "not_configured",
  KeyUnsafe: "key_unsafe",
  PortInUse: "port_in_use",
  Failed: "failed",
} as const;

export type RelayStateName = (typeof RelayState)[keyof typeof RelayState];
