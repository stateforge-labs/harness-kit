import { lstatSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

export type EnvSource = Readonly<Record<string, string | undefined>>;

export const EnvVar = {
  HookUrl: "HOOK_URL",
  HookToken: "HOOK_TOKEN",
  ShimTimeoutMs: "HOOK_SHIM_TIMEOUT_MS",
  ShimDebug: "HOOK_SHIM_DEBUG",
  ShimFail: "HOOK_SHIM_FAIL",
  ShimDenyReason: "HOOK_SHIM_DENY_REASON",
  PluginTimeoutMs: "HOOK_PLUGIN_TIMEOUT_MS",
  PluginFail: "HOOK_PLUGIN_FAIL",
  PluginDenyReason: "HOOK_PLUGIN_DENY_REASON",
  PluginMaxContinues: "HOOK_PLUGIN_MAX_CONTINUES",
  Port: "PORT",
  HookHost: "HOOK_HOST",
  HookSocket: "HOOK_SOCKET",
  HookLogFile: "HOOK_LOG_FILE",
  HookLogPayload: "HOOK_LOG_PAYLOAD",
  HookLogMaxBytes: "HOOK_LOG_MAX_BYTES",
  HookMaxBodyBytes: "HOOK_MAX_BODY_BYTES",
  HookShutdownGraceMs: "HOOK_SHUTDOWN_GRACE_MS",
  HookMiddleware: "HOOK_MIDDLEWARE",
  HookMiddlewareTimeoutMs: "HOOK_MIDDLEWARE_TIMEOUT_MS",
  XdgConfigHome: "XDG_CONFIG_HOME",
  XdgStateHome: "XDG_STATE_HOME",
  XdgDataHome: "XDG_DATA_HOME",
  ClientEnvFile: "HOOK_CLIENT_ENV",
  Runtime: "HOOK_RUNTIME",
  RefreshIntervalS: "HOOK_REFRESH_INTERVAL_S",
  RefreshRetryS: "HOOK_REFRESH_RETRY_S",
  AuthIssuer: "HOOK_AUTH_ISSUER",
  AuthClientId: "HOOK_AUTH_CLIENT_ID",
  AuthScope: "HOOK_AUTH_SCOPE",
  AgentIdleS: "HOOK_AGENT_IDLE_S",
  TokenStore: "HOOK_TOKEN_STORE",
  AuthPollScale: "HOOK_AUTH_POLL_SCALE",
  XdgRuntimeDir: "XDG_RUNTIME_DIR",
  Tmpdir: "TMPDIR",
  CodexHome: "CODEX_HOME",
  HeadersHelper: "HOOK_HEADERS_HELPER",
  HeadersHelperTimeoutMs: "HOOK_HEADERS_HELPER_TIMEOUT_MS",
  HeadersCacheDir: "HOOK_HEADERS_CACHE_DIR",
  AgentEntry: "HOOK_AGENT_ENTRY",
  RelayPort: "HOOK_RELAY_PORT",
  /** `1` when a Claude hook posts the relay key to the loopback port (written by install.sh). */
  RelayHttp: "HOOK_RELAY_HTTP",
  /** The relay socket unit the SessionStart check starts once when the port has no listener (install.sh writes it with HOOK_RELAY_HTTP). */
  RelayUnit: "HOOK_RELAY_UNIT",
  RelayKeyFile: "HOOK_RELAY_KEY_FILE",
  RelayPeerCheck: "HOOK_RELAY_PEER_CHECK",
  RelayHeadDeadlineMs: "HOOK_RELAY_HEAD_DEADLINE_MS",
  RelayBodyDeadlineMs: "HOOK_RELAY_BODY_DEADLINE_MS",
  TestSeams: "HOOK_TEST_SEAMS",
  KeyringTool: "HOOK_KEYRING_TOOL",
  ShimEnvHeaders: "HOOK_SHIM_ENV_HEADERS",
  HookAdmission: "HOOK_ADMISSION",
  IdentityUidHeader: "HOOK_IDENTITY_UID_HEADER",
  IdentityUserHeader: "HOOK_IDENTITY_USER_HEADER",
  IdentityGroupsHeader: "HOOK_IDENTITY_GROUPS_HEADER",
  IdentityLocaleHeader: "HOOK_IDENTITY_LOCALE_HEADER",
  HookClaims: "HOOK_CLAIMS",
  HookBudgetMs: "HOOK_BUDGET_MS",
  HookInstallDir: "HOOK_INSTALL_DIR",
  PolicyUrl: "HOOK_POLICY_URL",
  PolicyCaller: "HOOK_POLICY_CALLER",
  PolicyTimeoutMs: "HOOK_POLICY_TIMEOUT_MS",
  PolicyDefaultTtlS: "HOOK_POLICY_DEFAULT_TTL_S",
  PolicyCacheMax: "HOOK_POLICY_CACHE_MAX",
  UsageBatchSize: "HOOK_USAGE_BATCH_SIZE",
  UsageFlushMs: "HOOK_USAGE_FLUSH_MS",
  UsageQueueMax: "HOOK_USAGE_QUEUE_MAX",
  UsageRetries: "HOOK_USAGE_RETRIES",
  UsageTimeoutMs: "HOOK_USAGE_TIMEOUT_MS",
  Home: "HOME",
  Path: "PATH",
  CaptureLog: "CAPTURE_LOG",
  CaptureToken: "CAPTURE_TOKEN",
  CaptureResponse: "CAPTURE_RESPONSE",
  CaptureRules: "CAPTURE_RULES",
} as const;

export type EnvVarName = (typeof EnvVar)[keyof typeof EnvVar];

export const FailMode = { Open: "open", Closed: "closed" } as const;

const ENABLED = "1";

export const EnvDefault = {
  HookUrl: "http://127.0.0.1:8787",
  ClientTimeoutMs: 5000,
  DenyReason: "harness-hooks: the hook server did not answer, so this call is refused (fail-closed).",
  PluginMaxContinues: 8,
  Port: 8787,
  HookHost: "127.0.0.1",
  HookLogFile: "./data/events.jsonl",
  HookLogMaxBytes: 100 * 1024 * 1024,
  HookMaxBodyBytes: 32 * 1024 * 1024,
  HookShutdownGraceMs: 5000,
  HookMiddlewareTimeoutMs: 2000,
  HeadersHelperTimeoutMs: 3000,
  RefreshIntervalS: 86_400,
  RefreshRetryS: 900,
  AuthClientId: "mcp-gateway",
  AuthScope: "openid profile email offline_access",
  IdentityUidHeader: "x-eng-uid",
  IdentityUserHeader: "x-eng-user",
  IdentityGroupsHeader: "x-eng-groups",
  IdentityLocaleHeader: "x-eng-locale",
  HookClaims: "project,role,domain",
  HookBudgetMs: 1500,
  PolicyCaller: "hooks-server",
  PolicyTimeoutMs: 800,
  PolicyDefaultTtlS: 300,
  PolicyCacheMax: 1000,
  UsageBatchSize: 50,
  UsageFlushMs: 5000,
  UsageQueueMax: 1000,
  UsageRetries: 3,
  UsageTimeoutMs: 2000,
  CaptureResponse: "{}",
  CaptureRules: "[]",
} as const;

export const processEnv = (): EnvSource => process.env;

/**
 * The test seams (`HOOK_AGENT_ENTRY`, `HOOK_AUTH_POLL_SCALE`, `HOOK_KEYRING_TOOL`, `HOOK_RELAY_KEY_FILE`, `HOOK_RELAY_PEER_CHECK`) work only when `HOOK_TEST_SEAMS=1`. They are read from the
 * process environment alone: `client.env` cannot set them.
 */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** True for https, and for http only on a loopback host (the developer setup and the tests). */
export function isSecureUrl(text: string): boolean {
  try {
    const url = new URL(text);
    return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
  } catch {
    return false;
  }
}

export const testSeams = (source: EnvSource = processEnv()): boolean => source[EnvVar.TestSeams] === ENABLED;

export function setEnv(values: Partial<Record<EnvVarName, string | undefined>>): () => void {
  const saved = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  const apply = (v: Record<string, string | undefined>) => {
    for (const [k, x] of Object.entries(v)) {
      if (x === undefined) delete process.env[k];
      else process.env[k] = x;
    }
  };
  apply(values);
  return () => apply(saved);
}

// HOOK_HEADERS_HELPER is not a client.env key: the process environment may set it (developer install), the file may not.
const CLIENT_ENV_KEYS: ReadonlySet<string> = new Set([
  EnvVar.HookUrl,
  EnvVar.ShimEnvHeaders,
  EnvVar.ShimTimeoutMs,
  EnvVar.PluginTimeoutMs,
  EnvVar.Runtime,
  EnvVar.AuthIssuer,
  EnvVar.AuthClientId,
  EnvVar.AuthScope,
  EnvVar.RelayPort,
  EnvVar.RelayHttp,
  EnvVar.RelayUnit,
  EnvVar.ShimFail,
]);
const CLIENT_ENV_DIR = "harness-hooks";
const CLIENT_ENV_NAME = "client.env";
const CLIENT_ENV_ASSIGNMENT = "=";
const CLIENT_ENV_COMMENT = "#";
const OTHERS_WRITABLE_BITS = 0o022;
const SEMVER_AT_START = /^\d+\.\d+\.\d+/;

declare const __HARNESS_HOOKS_VERSION__: string | undefined;

/** Where the client config file is: `HOOK_CLIENT_ENV`, else `$XDG_CONFIG_HOME/harness-hooks/client.env`. */
export function clientEnvPath(source: EnvSource = processEnv()): string {
  return source[EnvVar.ClientEnvFile] || join(installEnv(source).configHome, CLIENT_ENV_DIR, CLIENT_ENV_NAME);
}

function ownRegularFile(file: string): boolean {
  try {
    const st = lstatSync(file);
    const uid = process.getuid?.();
    return st.isFile() && (uid === undefined || st.uid === uid);
  } catch {
    return false;
  }
}

function clientFileIsSafe(file: string): boolean {
  try {
    const st = lstatSync(file);
    const uid = process.getuid?.();
    if (!st.isFile() || (uid !== undefined && st.uid !== uid) || (st.mode & OTHERS_WRITABLE_BITS) !== 0) return false;
    return (statSync(dirname(file)).mode & OTHERS_WRITABLE_BITS) === 0;
  } catch {
    return false;
  }
}

/** Parses `KEY=value` lines. Nothing is interpreted or run; keys outside the client set (such as `HOOK_TOKEN`) are dropped. */
export function parseClientEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith(CLIENT_ENV_COMMENT)) continue;
    const at = line.indexOf(CLIENT_ENV_ASSIGNMENT);
    if (at < 0) continue;
    const key = line.slice(0, at).trim();
    if (CLIENT_ENV_KEYS.has(key)) out[key] = line.slice(at + CLIENT_ENV_ASSIGNMENT.length).trim();
  }
  return out;
}

/** The process environment with the client config file under it: a set process variable wins (except that `HOOK_SHIM_FAIL=closed` in either source closes); an unsafe or missing file adds nothing. */
export function withClientFile(source: EnvSource = processEnv()): EnvSource {
  const file = clientEnvPath(source);
  const safe = clientFileIsSafe(file);
  // A file that is not safe adds nothing, except that a regular file of ours may still close the client: it can only close, never redirect.
  if (!safe && !ownRegularFile(file)) return source;
  let values: Record<string, string>;
  try {
    values = parseClientEnv(readFileSync(file, "utf8"));
  } catch {
    return source;
  }
  if (!safe) return values[EnvVar.ShimFail] === FailMode.Closed ? { ...source, [EnvVar.ShimFail]: FailMode.Closed } : source;
  const merged: Record<string, string | undefined> = { ...source };
  for (const [key, value] of Object.entries(values)) if (merged[key] === undefined) merged[key] = value;
  // Fail-closed is the union of the two: a process value that is open, empty or junk never opens a client whose file says `closed`.
  if (values[EnvVar.ShimFail] === FailMode.Closed) merged[EnvVar.ShimFail] = FailMode.Closed;
  return merged;
}

/** The version of this package, or `0.0.0` when it cannot be read. */
export function packageVersion(): string {
  for (const relative of ["../package.json", "../../package.json"]) {
    try {
      const pkg: unknown = JSON.parse(readFileSync(new URL(relative, import.meta.url), "utf8"));
      const version = typeof pkg === "object" && pkg !== null ? (pkg as { version?: unknown }).version : undefined;
      if (typeof version === "string" && SEMVER_AT_START.test(version)) return version;
    } catch {
      continue;
    }
  }
  return "0.0.0";
}

/** `<version>+<serial>` from the build (`--define __HARNESS_HOOKS_VERSION__`), else `<package version>+dev`. */
export function clientVersion(): string {
  return typeof __HARNESS_HOOKS_VERSION__ === "string" && __HARNESS_HOOKS_VERSION__ ? __HARNESS_HOOKS_VERSION__ : `${packageVersion()}+dev`;
}

const positive = (v: string | undefined, fallback: number): number => (v && /^\d+$/.test(v) && Number(v) > 0 ? Number(v) : fallback);
const baseUrl = (v: string | undefined): string => (v ?? EnvDefault.HookUrl).replace(/\/+$/, "");

export interface ClientEnv {
  url: string;
  /** The static token. Empty when a header helper is set: then only the helper's headers authenticate. */
  token: string;
  timeoutMs: number;
  failClosed: boolean;
  denyReason: string;
}

const ENV_HEADER_NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const CLAIM_NAME_MAX = 32;
const CLAIM_NAME_PATTERN = new RegExp(`^[a-z0-9_-]{1,${CLAIM_NAME_MAX}}$`);
const ENV_HEADER_PAIR_SEPARATOR = ",";
const ENV_HEADER_ASSIGNMENT = "=";
const HEADERS_CACHE_PATH = ["harness-hooks", "headers"];

export interface HelperSettings {
  headersHelper: string;
  headersHelperTimeoutMs: number;
  headersCacheDir: string;
  envHeaders: Readonly<Record<string, string>>;
  envValues: Readonly<Record<string, string>>;
}

export interface ShimEnv extends ClientEnv, HelperSettings {
  debug: boolean;
}

export interface PluginEnv extends ClientEnv, HelperSettings {
  maxContinues: number;
}

function parseEnvHeaders(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of (raw ?? "").split(ENV_HEADER_PAIR_SEPARATOR)) {
    const at = pair.indexOf(ENV_HEADER_ASSIGNMENT);
    if (at < 0) continue;
    const name = pair.slice(0, at).trim();
    const claim = pair.slice(at + ENV_HEADER_ASSIGNMENT.length).trim();
    if (ENV_HEADER_NAME_PATTERN.test(name) && CLAIM_NAME_PATTERN.test(claim)) out[name] = claim;
  }
  return out;
}

function setEnvValues(source: EnvSource, names: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of names) {
    const value = source[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}

function helperSettings(source: EnvSource): HelperSettings {
  const envHeaders = parseEnvHeaders(source[EnvVar.ShimEnvHeaders]);
  return {
    headersHelper: source[EnvVar.HeadersHelper] ?? "",
    headersHelperTimeoutMs: positive(source[EnvVar.HeadersHelperTimeoutMs], EnvDefault.HeadersHelperTimeoutMs),
    headersCacheDir: source[EnvVar.HeadersCacheDir] || join(installEnv(source).stateHome, ...HEADERS_CACHE_PATH),
    envHeaders,
    envValues: setEnvValues(source, Object.keys(envHeaders)),
  };
}

const staticToken = (source: EnvSource): string => ((source[EnvVar.HeadersHelper] ?? "") === "" ? (source[EnvVar.HookToken] ?? "") : "");

export function shimEnv(source: EnvSource = withClientFile()): ShimEnv {
  return {
    url: baseUrl(source[EnvVar.HookUrl]),
    token: staticToken(source),
    timeoutMs: positive(source[EnvVar.ShimTimeoutMs], EnvDefault.ClientTimeoutMs),
    failClosed: source[EnvVar.ShimFail] === FailMode.Closed,
    denyReason: source[EnvVar.ShimDenyReason] || EnvDefault.DenyReason,
    debug: source[EnvVar.ShimDebug] === ENABLED,
    ...helperSettings(source),
  };
}

export function pluginEnv(source: EnvSource = withClientFile()): PluginEnv {
  return {
    url: baseUrl(source[EnvVar.HookUrl]),
    token: staticToken(source),
    timeoutMs: positive(source[EnvVar.PluginTimeoutMs], EnvDefault.ClientTimeoutMs),
    failClosed: source[EnvVar.PluginFail] === FailMode.Closed || source[EnvVar.ShimFail] === FailMode.Closed,
    denyReason: source[EnvVar.PluginDenyReason] || EnvDefault.DenyReason,
    maxContinues: positive(source[EnvVar.PluginMaxContinues], EnvDefault.PluginMaxContinues),
    ...helperSettings(source),
  };
}

export interface InstallEnv {
  configHome: string;
  stateHome: string;
  codexHome: string;
}

export function installEnv(source: EnvSource = processEnv()): InstallEnv {
  return {
    configHome: source[EnvVar.XdgConfigHome] ?? join(homedir(), ".config"),
    // A relative XDG_STATE_HOME is not a directory the XDG rules allow; install.sh ignores it the same way.
    stateHome: isAbsolute(source[EnvVar.XdgStateHome] ?? "") ? source[EnvVar.XdgStateHome]! : join(homedir(), ".local", "state"),
    codexHome: source[EnvVar.CodexHome] ?? join(homedir(), ".codex"),
  };
}

/** `$XDG_DATA_HOME`, else `~/.local/share`. */
export function installDataHome(source: EnvSource = processEnv()): string {
  return source[EnvVar.XdgDataHome] || join(homedir(), ".local", "share");
}

export interface CaptureEnv {
  log: string;
  token: string;
  response: string;
  rules: string;
}

export function captureEnv(source: EnvSource = processEnv()): CaptureEnv {
  const log = source[EnvVar.CaptureLog];
  const token = source[EnvVar.CaptureToken];
  if (!log || !token) throw new Error(`${EnvVar.CaptureLog} and ${EnvVar.CaptureToken} are required`);
  return { log, token, response: source[EnvVar.CaptureResponse] ?? EnvDefault.CaptureResponse, rules: source[EnvVar.CaptureRules] ?? EnvDefault.CaptureRules };
}

export const isEnabled = (v: string | undefined): boolean => v === ENABLED;
