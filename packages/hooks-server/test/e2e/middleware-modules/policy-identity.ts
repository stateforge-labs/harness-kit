import { appendFileSync } from "node:fs";
import { AuthentikTokenSource } from "../../../src/auth/index.ts";
import { DecisionLog, type Decision } from "../../../src/decision.ts";
import { createPolicyMiddleware, HttpRulesProvider } from "../../../src/policy/index.ts";
import type { Identity, Middleware } from "@stateforge-labs/harness-hooks";

const ENV = {
  url: "TEST_POLICY_URL",
  tokenUrl: "TEST_POLICY_TOKEN_URL",
  clientId: "TEST_POLICY_CLIENT_ID",
  assertionFile: "TEST_POLICY_ASSERTION_FILE",
  timeoutMs: "TEST_POLICY_TIMEOUT_MS",
  retryMs: "TEST_POLICY_RETRY_MS",
  decisions: "TEST_POLICY_DECISIONS",
} as const;

const FIELD = {
  uid: "__test_uid",
  user: "__test_user",
  groups: "__test_groups",
  locale: "__test_locale",
  claims: "__test_claims",
} as const;

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

const claimsOf = (value: unknown): Record<string, string> => {
  if (typeof value !== "object" || value === null) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
};

const identityInjector: Middleware = (ctx, next) => {
  const uid = text(ctx.raw[FIELD.uid]);
  if (uid === undefined) return next();
  const groups = Array.isArray(ctx.raw[FIELD.groups]) ? (ctx.raw[FIELD.groups] as string[]) : [];
  const identity: Identity = { uid, user: text(ctx.raw[FIELD.user]) ?? null, groups, locale: text(ctx.raw[FIELD.locale]) ?? null };
  return next({ ...ctx, identity, claims: claimsOf(ctx.raw[FIELD.claims]) });
};

class FileDecisionLog extends DecisionLog {
  override record(raw: object, decision: Decision): void {
    super.record(raw, decision);
    const file = process.env[ENV.decisions];
    if (file) appendFileSync(file, `${JSON.stringify(decision)}\n`);
  }
}

const provider = new HttpRulesProvider({
  url: process.env[ENV.url] ?? "",
  caller: "hooks-test",
  tokens: new AuthentikTokenSource({
    tokenUrl: process.env[ENV.tokenUrl] ?? "",
    clientId: process.env[ENV.clientId] ?? "",
    assertionFile: process.env[ENV.assertionFile] ?? "",
    timeoutMs: Number(process.env[ENV.timeoutMs] ?? 1000),
  }),
  timeoutMs: Number(process.env[ENV.timeoutMs] ?? 1000),
  defaultTtlS: 60,
  cacheMax: 100,
  retryAfterErrorMs: Number(process.env[ENV.retryMs] ?? 5000),
  onError: (message) => console.error(message),
});

const policyMiddleware = createPolicyMiddleware({
  provider,
  decisions: new FileDecisionLog(),
  onError: (message) => console.error(message),
});

export default [identityInjector, policyMiddleware];
