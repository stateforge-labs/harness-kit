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
 * Warming (C9, ADR 0008): a hook that arrives while the start-up refresh runs waits for that same refresh. A fail-open hook that arrives
 * in the start window (START_WINDOW_MS from the agent's process start) waits at most until the window ends, then answers `{}`; one that
 * arrives later waits at most LATER_HOOK_BUDGET_MS. A fail-closed client waits up to the hook timeout. The harness timeouts (Claude 10 s;
 * Codex has no `timeout`) and the client's own deadline (HOOK_SHIM_TIMEOUT_MS, 5 s) are far above the window.
 */
export const START_WINDOW_MS = 1000;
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
