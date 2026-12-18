import { HandleFailure } from "./core/constants.ts";
import { Kind, type NeutralKind } from "./core/event.ts";
import type { Claims, HookContext, Identity, Pipeline } from "./core/pipeline.ts";
import type { NeutralReply } from "./core/reply.ts";
import type { Common, Decoded, HarnessAdapter } from "./port.ts";

export interface Handled {
  harness: string;
  body: unknown;
  decoded: Decoded;
  common: Common;
  readonly reply: NeutralReply;
  readonly budgetExhausted: boolean;
}

export interface HandleOptions {
  onError?: (message: string, error: unknown) => void;
  identity?: Identity;
  claims?: Claims;
  budgetMs?: number;
}

const UNBUDGETED: readonly NeutralKind[] = [Kind.WorktreeCreate, Kind.WorktreeRemove];

const UNKNOWN: Decoded = { event: null, known: false, missing: [], wrong_type: [], meta: {} };

const EXPIRED = null;

interface Ran {
  reply: NeutralReply;
  budgetExhausted: boolean;
}

async function runBudgeted(
  pipeline: Pipeline,
  ctx: HookContext,
  budgetMs: number,
  harness: string,
  onError: (message: string, error: unknown) => void,
): Promise<Ran> {
  const pending = pipeline.run(ctx);
  void pending.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<typeof EXPIRED>((resolve) => {
    timer = setTimeout(() => resolve(EXPIRED), budgetMs);
  });
  let won: NeutralReply | typeof EXPIRED;
  try {
    won = await Promise.race([pending, expired]);
  } finally {
    clearTimeout(timer);
  }
  if (won !== EXPIRED) return { reply: won, budgetExhausted: false };
  onError(HandleFailure.BudgetExhausted(budgetMs, harness), undefined);
  const deny = pipeline.failClosed;
  return { reply: deny ? { deny } : {}, budgetExhausted: true };
}

export async function handle(
  adapter: HarnessAdapter,
  raw: Record<string, unknown>,
  pipeline: Pipeline,
  options: HandleOptions = {},
): Promise<Handled> {
  const onError = options.onError ?? (() => {});
  const common = adapter.common(raw);
  let decoded = UNKNOWN;
  let reply: NeutralReply = {};
  let budgetExhausted = false;
  try {
    decoded = adapter.decode(raw);
    if (decoded.event) {
      const ctx: HookContext = {
        event: decoded.event,
        rules: adapter.rules,
        raw,
        claims: options.claims ?? {},
        ...(options.identity ? { identity: options.identity } : {}),
      };
      const budgetMs = options.budgetMs ?? 0;
      if (budgetMs > 0 && !UNBUDGETED.includes(decoded.event.kind)) {
        const ran = await runBudgeted(pipeline, ctx, budgetMs, adapter.id, onError);
        reply = ran.reply;
        budgetExhausted = ran.budgetExhausted;
      } else {
        reply = await pipeline.run(ctx);
      }
    }
  } catch (err) {
    onError(`decode or pipeline failed (${adapter.id})`, err);
    const deny = pipeline.failClosed;
    reply = deny ? { deny } : {};
  }
  let body: unknown = {};
  try {
    body = adapter.encode(reply, raw);
  } catch (err) {
    onError(`encode failed (${adapter.id})`, err);
  }
  return { harness: adapter.id, body, decoded, common, reply, budgetExhausted };
}
