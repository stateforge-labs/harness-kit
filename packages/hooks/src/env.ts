import { homedir } from "node:os";
import { join } from "node:path";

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
  CodexHome: "CODEX_HOME",
  HeadersHelper: "HOOK_HEADERS_HELPER",
  HeadersHelperTimeoutMs: "HOOK_HEADERS_HELPER_TIMEOUT_MS",
  HeadersCacheDir: "HOOK_HEADERS_CACHE_DIR",
  ShimEnvHeaders: "HOOK_SHIM_ENV_HEADERS",
  HookAdmission: "HOOK_ADMISSION",
  IdentityUidHeader: "HOOK_IDENTITY_UID_HEADER",
  IdentityUserHeader: "HOOK_IDENTITY_USER_HEADER",
  IdentityGroupsHeader: "HOOK_IDENTITY_GROUPS_HEADER",
  IdentityLocaleHeader: "HOOK_IDENTITY_LOCALE_HEADER",
  HookClaims: "HOOK_CLAIMS",
  HookBudgetMs: "HOOK_BUDGET_MS",
  PolicyUrl: "HOOK_POLICY_URL",
  PolicyCaller: "HOOK_POLICY_CALLER",
  PolicyTokenUrl: "HOOK_POLICY_TOKEN_URL",
  PolicyClientId: "HOOK_POLICY_CLIENT_ID",
  PolicyAssertionFile: "HOOK_POLICY_ASSERTION_FILE",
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

const positive = (v: string | undefined, fallback: number): number => (v && /^\d+$/.test(v) && Number(v) > 0 ? Number(v) : fallback);
const baseUrl = (v: string | undefined): string => (v ?? EnvDefault.HookUrl).replace(/\/+$/, "");

export interface ClientEnv {
  url: string;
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

export interface ShimEnv extends ClientEnv {
  debug: boolean;
  headersHelper: string;
  headersHelperTimeoutMs: number;
  headersCacheDir: string;
  envHeaders: Readonly<Record<string, string>>;
  envValues: Readonly<Record<string, string>>;
}

export interface PluginEnv extends ClientEnv {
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

export function shimEnv(source: EnvSource = processEnv()): ShimEnv {
  const envHeaders = parseEnvHeaders(source[EnvVar.ShimEnvHeaders]);
  return {
    url: baseUrl(source[EnvVar.HookUrl]),
    token: source[EnvVar.HookToken] ?? "",
    timeoutMs: positive(source[EnvVar.ShimTimeoutMs], EnvDefault.ClientTimeoutMs),
    failClosed: source[EnvVar.ShimFail] === FailMode.Closed,
    denyReason: source[EnvVar.ShimDenyReason] || EnvDefault.DenyReason,
    debug: source[EnvVar.ShimDebug] === ENABLED,
    headersHelper: source[EnvVar.HeadersHelper] ?? "",
    headersHelperTimeoutMs: positive(source[EnvVar.HeadersHelperTimeoutMs], EnvDefault.HeadersHelperTimeoutMs),
    headersCacheDir: source[EnvVar.HeadersCacheDir] || join(installEnv(source).stateHome, ...HEADERS_CACHE_PATH),
    envHeaders,
    envValues: setEnvValues(source, Object.keys(envHeaders)),
  };
}

export function pluginEnv(source: EnvSource = processEnv()): PluginEnv {
  return {
    url: baseUrl(source[EnvVar.HookUrl]),
    token: source[EnvVar.HookToken] ?? "",
    timeoutMs: positive(source[EnvVar.PluginTimeoutMs], EnvDefault.ClientTimeoutMs),
    failClosed: source[EnvVar.PluginFail] === FailMode.Closed,
    denyReason: source[EnvVar.PluginDenyReason] || EnvDefault.DenyReason,
    maxContinues: positive(source[EnvVar.PluginMaxContinues], EnvDefault.PluginMaxContinues),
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
    stateHome: source[EnvVar.XdgStateHome] ?? join(homedir(), ".local", "state"),
    codexHome: source[EnvVar.CodexHome] ?? join(homedir(), ".codex"),
  };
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
