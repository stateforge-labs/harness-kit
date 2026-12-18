import { isAbsolute } from "node:path";
import { EnvDefault, EnvVar, isEnabled, processEnv, type EnvSource } from "@stateforge-labs/harness-hooks";
import { AdmissionMode } from "@stateforge-labs/harness-hooks/endpoint";
import { z } from "zod";
import { ADMISSION_MODES, CLAIM_NAME, HEADER_NAME, REMOVED_POLICY_TOKEN } from "./constants.ts";
import { isLoopbackHost } from "./net.ts";

export type AdmissionName = (typeof ADMISSION_MODES)[number];

export class ConfigError extends Error {}

const digits = (name: string, min: number, max: number) => {
  const message = `${name} must be a whole number from ${min} to ${max}`;
  return z.string().regex(/^\d+$/, message).transform(Number).pipe(z.number().min(min, message).max(max, message));
};

const headerName = (name: string) => z.string().regex(HEADER_NAME, `${name} must be a header name of lower-case letters, digits and -`);

const EnvSchema = z.object({
  [EnvVar.Port]: digits(EnvVar.Port, 0, 65535).default(EnvDefault.Port),
  [EnvVar.HookHost]: z.string().min(1, `${EnvVar.HookHost} must not be empty`).default(EnvDefault.HookHost),
  [EnvVar.HookSocket]: z
    .string()
    .default("")
    .refine((v) => v === "" || isAbsolute(v), `${EnvVar.HookSocket} must be an absolute path`),
  [EnvVar.HookToken]: z.string().default(""),
  [EnvVar.HookLogFile]: z.string().default(EnvDefault.HookLogFile),
  [EnvVar.HookLogPayload]: z.string().default("").transform(isEnabled),
  [EnvVar.HookLogMaxBytes]: digits(EnvVar.HookLogMaxBytes, 1, Number.MAX_SAFE_INTEGER).default(EnvDefault.HookLogMaxBytes),
  [EnvVar.HookMaxBodyBytes]: digits(EnvVar.HookMaxBodyBytes, 1, Number.MAX_SAFE_INTEGER).default(EnvDefault.HookMaxBodyBytes),
  [EnvVar.HookShutdownGraceMs]: digits(EnvVar.HookShutdownGraceMs, 0, 600_000).default(EnvDefault.HookShutdownGraceMs),
  [EnvVar.HookMiddleware]: z
    .string()
    .default("")
    .transform((v) => v.split(",").map((p) => p.trim()).filter((p) => p !== ""))
    .refine((paths) => paths.every((p) => isAbsolute(p)), `${EnvVar.HookMiddleware} must be a comma-separated list of absolute file paths`),
  [EnvVar.HookMiddlewareTimeoutMs]: digits(EnvVar.HookMiddlewareTimeoutMs, 1, 60_000).default(EnvDefault.HookMiddlewareTimeoutMs),
  [EnvVar.HookAdmission]: z
    .string()
    .default("")
    .refine((v) => v === "" || ADMISSION_MODES.includes(v), `${EnvVar.HookAdmission} must be one of ${ADMISSION_MODES.join(", ")}`),
  [EnvVar.HookInstallDir]: z
    .string()
    .default("")
    .refine((v) => v === "" || isAbsolute(v), `${EnvVar.HookInstallDir} must be an absolute path`),
  [EnvVar.IdentityUidHeader]: headerName(EnvVar.IdentityUidHeader).default(EnvDefault.IdentityUidHeader),
  [EnvVar.IdentityUserHeader]: headerName(EnvVar.IdentityUserHeader).default(EnvDefault.IdentityUserHeader),
  [EnvVar.IdentityGroupsHeader]: headerName(EnvVar.IdentityGroupsHeader).default(EnvDefault.IdentityGroupsHeader),
  [EnvVar.IdentityLocaleHeader]: headerName(EnvVar.IdentityLocaleHeader).default(EnvDefault.IdentityLocaleHeader),
  [EnvVar.HookClaims]: z
    .string()
    .default(EnvDefault.HookClaims)
    .transform((v) => v.split(",").map((p) => p.trim()).filter((p) => p !== ""))
    .refine((names) => names.every((n) => CLAIM_NAME.test(n)), `${EnvVar.HookClaims} must be a comma-separated list of names of 1 to 32 characters from a-z, 0-9, _ and -`),
  [EnvVar.HookBudgetMs]: digits(EnvVar.HookBudgetMs, 0, 600_000).default(EnvDefault.HookBudgetMs),
  [EnvVar.PolicyUrl]: z
    .string()
    .default("")
    .refine((v) => v === "" || URL.canParse(v), `${EnvVar.PolicyUrl} must be an absolute URL`),
  [EnvVar.PolicyCaller]: z.string().min(1, `${EnvVar.PolicyCaller} must not be empty`).default(EnvDefault.PolicyCaller),
  [EnvVar.PolicyTokenUrl]: z
    .string()
    .default("")
    .refine((v) => v === "" || URL.canParse(v), `${EnvVar.PolicyTokenUrl} must be an absolute URL`),
  [EnvVar.PolicyClientId]: z.string().default(""),
  [EnvVar.PolicyAssertionFile]: z
    .string()
    .default("")
    .refine((v) => v === "" || isAbsolute(v), `${EnvVar.PolicyAssertionFile} must be an absolute path`),
  [EnvVar.PolicyTokenScope]: z.string().trim().min(1, `${EnvVar.PolicyTokenScope} must not be empty`).default(EnvDefault.PolicyTokenScope),
  [EnvVar.PolicyTimeoutMs]: digits(EnvVar.PolicyTimeoutMs, 1, 60_000).default(EnvDefault.PolicyTimeoutMs),
  [EnvVar.PolicyDefaultTtlS]: digits(EnvVar.PolicyDefaultTtlS, 0, 86_400).default(EnvDefault.PolicyDefaultTtlS),
  [EnvVar.PolicyCacheMax]: digits(EnvVar.PolicyCacheMax, 1, 1_000_000).default(EnvDefault.PolicyCacheMax),
  [EnvVar.UsageBatchSize]: digits(EnvVar.UsageBatchSize, 1, 10_000).default(EnvDefault.UsageBatchSize),
  [EnvVar.UsageFlushMs]: digits(EnvVar.UsageFlushMs, 1, 3_600_000).default(EnvDefault.UsageFlushMs),
  [EnvVar.UsageQueueMax]: digits(EnvVar.UsageQueueMax, 1, 1_000_000).default(EnvDefault.UsageQueueMax),
  [EnvVar.UsageRetries]: digits(EnvVar.UsageRetries, 0, 20).default(EnvDefault.UsageRetries),
  [EnvVar.UsageTimeoutMs]: digits(EnvVar.UsageTimeoutMs, 1, 60_000).default(EnvDefault.UsageTimeoutMs),
});

export interface PolicyAuthConfig {
  readonly tokenUrl: string;
  readonly clientId: string;
  readonly assertionFile: string;
  readonly scope: string;
}

export interface PolicyConfig {
  readonly url: string;
  readonly caller: string;
  readonly auth: PolicyAuthConfig;
  readonly timeoutMs: number;
  readonly defaultTtlS: number;
  readonly cacheMax: number;
}

export interface UsageConfig {
  readonly batchSize: number;
  readonly flushMs: number;
  readonly queueMax: number;
  readonly retries: number;
  readonly timeoutMs: number;
}

export class ServerConfig {
  readonly port: number;
  readonly host: string;
  readonly socketPath: string | undefined;
  readonly token: string;
  readonly logFile: string;
  readonly logFullPayload: boolean;
  readonly logMaxBytes: number;
  readonly maxBodyBytes: number;
  readonly shutdownGraceMs: number;
  readonly middleware: readonly string[];
  readonly middlewareTimeoutMs: number;
  readonly admission: AdmissionName;
  readonly installDir: string | undefined;
  readonly identityHeaders: { uid: string; user: string; groups: string; locale: string };
  readonly claims: readonly string[];
  readonly budgetMs: number;
  readonly policy: PolicyConfig | undefined;
  readonly usage: UsageConfig;

  constructor(env: EnvSource = processEnv()) {
    if (env[REMOVED_POLICY_TOKEN] !== undefined) {
      throw new ConfigError(`${REMOVED_POLICY_TOKEN} is no longer supported: the policy service is called with an Authentik token (set ${EnvVar.PolicyTokenUrl}, ${EnvVar.PolicyClientId} and ${EnvVar.PolicyAssertionFile})`);
    }
    const parsed = EnvSchema.safeParse(env);
    if (!parsed.success) throw new ConfigError(parsed.error.issues.map((i) => i.message).join("; "));
    const e = parsed.data;
    this.port = e[EnvVar.Port];
    this.host = e[EnvVar.HookHost];
    this.socketPath = e[EnvVar.HookSocket] === "" ? undefined : e[EnvVar.HookSocket];
    this.token = e[EnvVar.HookToken];
    this.logFile = e[EnvVar.HookLogFile];
    this.logFullPayload = e[EnvVar.HookLogPayload];
    this.logMaxBytes = e[EnvVar.HookLogMaxBytes];
    this.maxBodyBytes = e[EnvVar.HookMaxBodyBytes];
    this.shutdownGraceMs = e[EnvVar.HookShutdownGraceMs];
    this.middleware = e[EnvVar.HookMiddleware];
    this.middlewareTimeoutMs = e[EnvVar.HookMiddlewareTimeoutMs];
    const chosen = e[EnvVar.HookAdmission];
    this.admission = (chosen === "" ? (this.token === "" ? AdmissionMode.Loopback : AdmissionMode.Token) : chosen) as AdmissionName;
    this.installDir = e[EnvVar.HookInstallDir] === "" ? undefined : e[EnvVar.HookInstallDir];
    this.identityHeaders = {
      uid: e[EnvVar.IdentityUidHeader],
      user: e[EnvVar.IdentityUserHeader],
      groups: e[EnvVar.IdentityGroupsHeader],
      locale: e[EnvVar.IdentityLocaleHeader],
    };
    this.claims = e[EnvVar.HookClaims];
    this.budgetMs = e[EnvVar.HookBudgetMs];
    this.policy =
      e[EnvVar.PolicyUrl] === ""
        ? undefined
        : {
            url: e[EnvVar.PolicyUrl],
            caller: e[EnvVar.PolicyCaller],
            auth: { tokenUrl: e[EnvVar.PolicyTokenUrl], clientId: e[EnvVar.PolicyClientId], assertionFile: e[EnvVar.PolicyAssertionFile], scope: e[EnvVar.PolicyTokenScope] },
            timeoutMs: e[EnvVar.PolicyTimeoutMs],
            defaultTtlS: e[EnvVar.PolicyDefaultTtlS],
            cacheMax: e[EnvVar.PolicyCacheMax],
          };
    this.usage = {
      batchSize: e[EnvVar.UsageBatchSize],
      flushMs: e[EnvVar.UsageFlushMs],
      queueMax: e[EnvVar.UsageQueueMax],
      retries: e[EnvVar.UsageRetries],
      timeoutMs: e[EnvVar.UsageTimeoutMs],
    };
    if (this.admission === AdmissionMode.TrustedProxy && this.token !== "") {
      throw new ConfigError(`${EnvVar.HookAdmission}=${AdmissionMode.TrustedProxy} cannot be combined with ${EnvVar.HookToken}: the gateway's identity is the only credential, so unset ${EnvVar.HookToken}`);
    }
    if (this.policy !== undefined) {
      const missing = [
        [EnvVar.PolicyTokenUrl, this.policy.auth.tokenUrl],
        [EnvVar.PolicyClientId, this.policy.auth.clientId],
        [EnvVar.PolicyAssertionFile, this.policy.auth.assertionFile],
      ].filter(([, value]) => value === "");
      if (missing.length > 0) throw new ConfigError(`${missing.map(([name]) => name).join(", ")} must be set when ${EnvVar.PolicyUrl} is set`);
    }
    if (this.admission === AdmissionMode.Token && this.token === "") {
      throw new ConfigError(`${EnvVar.HookAdmission}=${AdmissionMode.Token} needs ${EnvVar.HookToken}`);
    }
    if (this.admission !== AdmissionMode.TrustedProxy && this.token === "" && this.socketPath === undefined && !isLoopbackHost(this.host)) {
      throw new ConfigError(`${EnvVar.HookToken} is empty, so the server only starts on a loopback address, not on ${this.host}`);
    }
  }
}
