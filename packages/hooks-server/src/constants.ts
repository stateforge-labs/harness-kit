export const SOCKET_MODE = 0o600;
export const SOCKET_UMASK = 0o177;

export const SocketFailure = {
  NotSocket: (path: string) => `${path} exists and is not a socket; refusing to remove it`,
  InUse: (path: string) => `${path} is already served by another process`,
} as const;

export const ADMISSION_MODES: readonly string[] = ["token", "loopback", "trusted-proxy"];
export const HEADER_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const CLAIM_NAME = /^[a-z0-9_-]{1,32}$/;
export const USAGE_JOIN_TTL_MS = 30 * 60 * 1000;
export const USAGE_JOIN_MAX_ENTRIES = 5000;
export const USAGE_CLOSE_DEADLINE_MS = 2000;
export const STDOUT_LOG = "-";
export const REMOVED_POLICY_TOKEN = "HOOK_POLICY_TOKEN";
