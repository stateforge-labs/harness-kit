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
  /** The first refresh after the agent started is still running (C9): a fallback answer, no notice. */
  Warming: "warming",
} as const;

/**
 * Warming (C9): a hook that arrives while the start-up refresh runs waits for that same refresh, within its own budget; when the budget
 * ends first, a fail-open hook answers `{}`. Both budgets are sized so that the hook's end-to-end time, as the harness sees it, stays
 * well under the 150 ms cold target (derivation in docs/plans/g13-fast-hook-client/contract.md, C9 as built).
 *
 * - FIRST: the hook that activated the agent (and any hook that arrives before this budget has run out: it was queued in the socket
 *   while the agent booted). It began before the agent existed, so its deadline counts from the agent process start. End to end:
 *   this budget 110 + the rest 16 (binary start 14, activation lead and answer, measured: 101 ms end to end for an 85 ms budget) = about 126 ms.
 * - LATER: a hook that arrives after that, counted from its own arrival. End to end: binary start 14 + this budget 110 + answer 4 =
 *   about 128 ms (an `http` hook has about 5 ms instead of 14, so more margin).
 */
export const FIRST_HOOK_BUDGET_MS = 110;
export const LATER_HOOK_BUDGET_MS = 110;

/** The file `harness-hooks status` and the agent share: the login is needed again (C9). Under `$XDG_STATE_HOME/harness-hooks/`. */
export const LOGIN_NEEDED_FILE = "login-needed";
export const LOGIN_NEEDED_DIR = "harness-hooks";
export const LoginNeeded = {
  NotLoggedIn: "not_logged_in",
  RefreshRefused: "refresh_refused",
  KeyringUnavailable: "keyring_unavailable",
} as const;
export const LOGIN_NEEDED_PATTERN = /^([a-z_]{1,32}) (\S{1,40})\n?$/;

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
  /** An open connection that sends nothing for this long is closed (C8). */
  IdleTimeoutMs: 60_000,
  HeadLimitBytes: 16 * 1024,
  /** The whole header block must arrive within this long of its first byte (a client that drips it is cut). */
  HeadDeadlineMs: 10_000,
  /** At most this many open connections: a flood from another user costs a refusal, not the agent's memory and CPU (F2). */
  MaxConnections: 32,
  /** The whole body must arrive within this long of its head (a client that drips it is cut, F3). */
  BodyDeadlineMs: 30_000,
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
  /** An inherited socket that is not the expected one is not served (C8). */
  InheritedInvalid: "inherited_invalid",
} as const;

export type RelayStateName = (typeof RelayState)[keyof typeof RelayState];
