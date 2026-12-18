import { createHash } from "node:crypto";
import { Kind, type Middleware } from "@stateforge-labs/harness-hooks";
import { AuthentikTokenSource } from "../../../src/auth/index.ts";
import { DecisionLog } from "../../../src/decision.ts";
import { createUsage } from "../../../src/usage/index.ts";

const DEFAULT = { batchSize: 1, flushMs: 20, queueMax: 100, retries: 0, timeoutMs: 2000, backoffBaseMs: 10, ttlMs: 60000, maxEntries: 100 };
const CLAIMS = ["role", "project", "domain"] as const;
const POLICY = "test-policy";
const RULE_DENY = "TEST-RULE-DENY";
const EFFORT = "high";
const AGENT = "Agent";
const CALLER = "test-caller";
const CLOSE_DEADLINE_MS = 2000;
const CLOSE_ON_TERM = "TEST_USAGE_CLOSE_ON_TERM";

const num = (name: string, fallback: number): number => (process.env[name] === undefined ? fallback : Number(process.env[name]));
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

const decisions = new DecisionLog();

function claimsOf(raw: Readonly<Record<string, unknown>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of CLAIMS) {
    const v = raw[`__test_${k}`];
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

const injector: Middleware = (ctx, next) => {
  const uid = ctx.raw.__test_uid;
  if (typeof uid !== "string") return next();
  return next({ ...ctx, identity: { uid, user: null, groups: [], locale: null }, claims: claimsOf(ctx.raw) });
};

const decider: Middleware = (ctx, next) => {
  if (ctx.event.kind !== Kind.PreTool || ctx.raw.tool_name !== AGENT) return next();
  const prompt = (ctx.raw.tool_input as { prompt?: string } | undefined)?.prompt ?? "";
  const deny = ctx.raw.__test_verdict === "deny";
  decisions.record(ctx.raw, {
    kind: deny ? "deny" : "allow",
    ruleId: deny ? RULE_DENY : null,
    policySha256: sha(POLICY),
    role: null,
    requestedModel: null,
    effort: EFFORT,
    promptChars: prompt.length,
    promptSha256: sha(prompt),
  });
  return deny ? { deny: { reason: "TEST-DENY-REASON" } } : next();
};

const usage = createUsage({
  sink: {
    url: process.env.TEST_USAGE_URL ?? "",
    caller: CALLER,
    tokens: new AuthentikTokenSource({
      tokenUrl: process.env.TEST_USAGE_TOKEN_URL ?? "",
      clientId: process.env.TEST_USAGE_CLIENT_ID ?? "",
      assertionFile: process.env.TEST_USAGE_ASSERTION_FILE ?? "",
      timeoutMs: num("TEST_USAGE_TIMEOUT_MS", DEFAULT.timeoutMs),
    }),
    batchSize: num("TEST_USAGE_BATCH_SIZE", DEFAULT.batchSize),
    flushMs: num("TEST_USAGE_FLUSH_MS", DEFAULT.flushMs),
    queueMax: num("TEST_USAGE_QUEUE_MAX", DEFAULT.queueMax),
    retries: num("TEST_USAGE_RETRIES", DEFAULT.retries),
    timeoutMs: num("TEST_USAGE_TIMEOUT_MS", DEFAULT.timeoutMs),
    backoffBaseMs: num("TEST_USAGE_BACKOFF_MS", DEFAULT.backoffBaseMs),
  },
  joiner: { ttlMs: num("TEST_USAGE_TTL_MS", DEFAULT.ttlMs), maxEntries: num("TEST_USAGE_MAX_ENTRIES", DEFAULT.maxEntries) },
  decisions,
});

let termArmed = false;
const closeOnTerm: Middleware = (_ctx, next) => {
  if (!termArmed) {
    termArmed = true;
    process.removeAllListeners("SIGTERM");
    process.on("SIGTERM", () => void usage.sink.close(CLOSE_DEADLINE_MS).then(() => process.exit(0)));
  }
  return next();
};

export default [...(process.env[CLOSE_ON_TERM] === "1" ? [closeOnTerm] : []), injector, usage.middleware, decider];
