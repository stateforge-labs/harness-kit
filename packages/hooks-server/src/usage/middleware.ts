import { createHash } from "node:crypto";
import type { Middleware } from "@stateforge-labs/harness-hooks";
import type { DecisionLog } from "../decision.ts";
import { DIGEST_ENCODING, PayloadKey, SESSION_DIGEST_ALGORITHM } from "./constants.ts";
import { HttpUsageSink, type UsageSinkOptions } from "./sink.ts";
import { UsageJoiner, type UsageJoinerOptions } from "./join.ts";

export interface UsageMiddlewareOptions {
  joiner: UsageJoiner;
  decisions: DecisionLog;
}

export interface UsageOptions {
  sink: UsageSinkOptions;
  joiner: Omit<UsageJoinerOptions, "emit">;
  decisions: DecisionLog;
}

export interface Usage {
  middleware: Middleware;
  sink: HttpUsageSink;
}

const sessionKeyOf = (sessionId: unknown): string | null =>
  typeof sessionId === "string" ? createHash(SESSION_DIGEST_ALGORITHM).update(sessionId).digest(DIGEST_ENCODING) : null;

export function createUsageMiddleware(options: UsageMiddlewareOptions): Middleware {
  const { joiner, decisions } = options;
  return async (ctx, next) => {
    const reply = await next();
    try {
      if (ctx.identity) {
        joiner.observe({
          kind: ctx.event.kind,
          payload: ctx.raw,
          identity: ctx.identity,
          claims: ctx.claims,
          decision: decisions.take(ctx.raw),
          sessionKey: sessionKeyOf(ctx.raw[PayloadKey.SessionId]),
        });
      }
    } catch {}
    return reply;
  };
}

export function createUsage(options: UsageOptions): Usage {
  const sink = new HttpUsageSink(options.sink);
  const joiner = new UsageJoiner({ ...options.joiner, emit: (record, identity) => sink.push(record, identity) });
  return { middleware: createUsageMiddleware({ joiner, decisions: options.decisions }), sink };
}
