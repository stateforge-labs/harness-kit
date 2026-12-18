export const HEADER_CONTENT_TYPE = "content-type";
export const HEADER_AUTHORIZATION = "authorization";
export const JSON_CONTENT_TYPE = "application/json";
export const BEARER_PREFIX = "Bearer ";
export const EXTRA_HEADER_PREFIX = "x-hook-";
export const DROPPED_HEADERS: ReadonlySet<string> = new Set([
  HEADER_CONTENT_TYPE,
  "content-length",
  "host",
  "connection",
  "transfer-encoding",
  "te",
  "upgrade",
  "expect",
  "trailer",
  "keep-alive",
  "proxy-authorization",
  "cookie",
]);
export const HEADER_NAME_PATTERN = /^[A-Za-z0-9-]+$/;
export const HEADER_LINE_BREAK = /[\r\n]/;
export const HEADER_VALUE_PATTERN = /^[\x20-\x7e]*$/;

export const SHIM_ENV_VALUE_MAX = 128;
export const SHIM_ENV_VALUE_PATTERN = new RegExp(`^[A-Za-z0-9._:@/-]{1,${SHIM_ENV_VALUE_MAX}}$`);

export const HELPER_SHELL = "sh";
export const HELPER_SHELL_FLAG = "-c";
export const HELPER_STDOUT_CAP_BYTES = 64 * 1024;
export const HELPER_KILL_SIGNAL = "SIGKILL";
export const HELPER_FAILED = "headers helper failed";
export const HELPER_STDIO_IGNORE = "ignore";
export const HELPER_STDIO_PIPE = "pipe";
export const HELPER_EVENT_DATA = "data";
export const HELPER_EVENT_ERROR = "error";
export const HELPER_EVENT_EXIT = "exit";
export const HELPER_DRAIN_MS = 50;
export const EXIT_CODE_OK = 0;
export const TIMEOUT_ERROR_NAME = "TimeoutError";

export const JWT_SEPARATOR = ".";
export const JWT_SEGMENTS = 3;
export const JWT_PAYLOAD_INDEX = 1;
export const JWT_EXP_CLAIM = "exp";
export const MS_PER_SECOND = 1000;
export const EXPIRY_SKEW_MS = 30_000;

export const CACHE_DIR_MODE = 0o700;
export const CACHE_FILE_MODE = 0o600;
export const CACHE_UNSAFE_MODE_BITS = 0o077;
export const CACHE_NO_UID = 0;
export const CACHE_HASH = "sha256";
export const CACHE_KEY_SEPARATOR = "=";
export const CACHE_FILE_SUFFIX = ".json";
export const CACHE_TMP_SUFFIX = ".tmp";

export const UTF8 = "utf8";
export const BASE64URL = "base64url";
export const HEX = "hex";

export const HEADER_CLIENT = "x-hook-client";
export const CLIENT_PRODUCT = "harness-hooks";
