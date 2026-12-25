import { GATE_KINDS, HandleFailure, UnansweredReason } from "./core/constants.ts";
import { Kind, type NeutralEvent, type NeutralKind } from "./core/event.ts";
import { FaultSkip, type Claims, type FaultResolver, type HookContext, type Identity, type Pipeline, type RunOptions } from "./core/pipeline.ts";
import type { Deny, NeutralReply } from "./core/reply.ts";
import type { Common, Decoded, HarnessAdapter } from "./port.ts";

export interface Handled {
  harness: string;
  body: unknown;
  decoded: Decoded;
  common: Common;
  readonly reply: NeutralReply;
  readonly budgetExhausted: boolean;
  /** Why a strict `handle()` has no answer to act on; null when it has one, and always null without `strict`. */
  readonly unanswered: UnansweredReason | null;
}

export interface HandleOptions {
  onError?: (message: string, error: unknown) => void;
  identity?: Identity;
  claims?: Claims;
  budgetMs?: number;
  /**
   * Refuse when the hooks broke. A gate event (`pre-tool`, `permission-request`) with no sound answer gets `deny`. A `stop`
   * check that broke is reported in `Handled.unanswered`, because a deny means nothing there.
   */
  readonly strict?: { readonly deny: Deny };
}

const UNBUDGETED: readonly NeutralKind[] = [Kind.WorktreeCreate, Kind.WorktreeRemove];

const UNKNOWN: Decoded = { event: null, known: false, missing: [], wrong_type: [], meta: {} };

const EXPIRED = null;

const isGate = (event: NeutralEvent | null): boolean => event !== null && GATE_KINDS.includes(event.kind);

const isStop = (event: NeutralEvent | null): boolean => event?.kind === Kind.Stop;

/** What `strict` makes of one call. Without `strict` every method leaves the answer as it is and `reason` stays null. */
interface Verdict {
  readonly reason: UnansweredReason | null;
  /** Whether this pipeline may answer at all. */
  trusts(pipeline: Pipeline): boolean;
  /** Keeps the first reason this call was given. */
  note(reason: UnansweredReason): void;
  /** How the pipeline resolves the fault of a layer for this event. */
  faults(event: NeutralEvent): RunOptions;
  /** The reply when the pipeline gave none. */
  noReply(event: NeutralEvent | null, reason: UnansweredReason): NeutralReply;
  /** The reply when the pipeline gave one. */
  replied(event: NeutralEvent, reply: NeutralReply): NeutralReply;
  /** The deny to send when the reply of this event cannot be encoded. */
  fallback(event: NeutralEvent | null): NeutralReply | null;
}

/** A deny that says why. One without a text reason gets the reason of `fallback` and keeps what else it holds. */
function withReason(given: Deny, fallback: Deny): Deny {
  if (typeof given.reason === "string" && given.reason !== "") return given;
  const kept = typeof given === "object" ? given : {};
  return { ...fallback, ...kept, reason: fallback.reason };
}

function failClosedReply(pipeline: Pipeline): NeutralReply {
  const deny = pipeline.failClosed;
  return deny ? { deny } : {};
}

const lenient = (pipeline: Pipeline): Verdict => ({
  reason: null,
  trusts: () => true,
  note: () => {},
  faults: () => ({}),
  noReply: () => failClosedReply(pipeline),
  replied: (_event, reply) => reply,
  fallback: () => null,
});

function strictVerdict(pipeline: Pipeline, deny: Deny): Verdict {
  let first: UnansweredReason | null = null;
  const note = (reason: UnansweredReason): void => {
    first ??= reason;
  };
  const denyOnFault: FaultResolver = (chosen) => chosen ?? { deny };
  const reportStopFault: FaultResolver = (chosen) => {
    if (chosen !== FaultSkip) note(UnansweredReason.LayerFault);
    return chosen ?? FaultSkip;
  };
  return {
    get reason() {
      return first;
    },
    trusts: (candidate) => candidate.resolvesFaults === true,
    note,
    faults(event) {
      if (isGate(event)) return { resolveFault: denyOnFault };
      if (isStop(event)) return { resolveFault: reportStopFault };
      return {};
    },
    noReply(event, reason) {
      if (isGate(event)) return { deny };
      if (isStop(event)) note(reason);
      return failClosedReply(pipeline);
    },
    replied(event, reply) {
      if (!isGate(event)) return reply;
      if (reply.deny) return { ...reply, deny: withReason(reply.deny, deny) };
      return event.tool ? reply : { deny };
    },
    fallback: (event) => (isGate(event) ? { deny } : null),
  };
}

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
  verdict: Verdict,
): Promise<Ran> {
  const pending = pipeline.run(ctx, verdict.faults(ctx.event));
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
  if (won !== EXPIRED) return { reply: verdict.replied(ctx.event, won), budgetExhausted: false };
  onError(HandleFailure.BudgetExhausted(budgetMs, harness), undefined);
  return { reply: verdict.noReply(ctx.event, UnansweredReason.BudgetExhausted), budgetExhausted: true };
}

/** The encoded body, or null when the adapter could not encode the reply. */
function tryEncode(
  adapter: HarnessAdapter,
  reply: NeutralReply,
  raw: Record<string, unknown>,
  onError: (message: string, error: unknown) => void,
): { readonly body: unknown } | null {
  try {
    return { body: adapter.encode(reply, raw) };
  } catch (err) {
    onError(`encode failed (${adapter.id})`, err);
    return null;
  }
}

export async function handle(
  adapter: HarnessAdapter,
  raw: Record<string, unknown>,
  pipeline: Pipeline,
  options: HandleOptions = {},
): Promise<Handled> {
  const onError = options.onError ?? (() => {});
  const common = adapter.common(raw);
  const verdict = options.strict ? strictVerdict(pipeline, options.strict.deny) : lenient(pipeline);
  let decoded = UNKNOWN;
  let reply: NeutralReply = {};
  let budgetExhausted = false;
  try {
    decoded = adapter.decode(raw);
    if (!decoded.event) {
      verdict.note(UnansweredReason.NotDecoded);
    } else if (!verdict.trusts(pipeline)) {
      onError(HandleFailure.UnmarkedPipeline(adapter.id), undefined);
      reply = verdict.noReply(decoded.event, UnansweredReason.PipelineFailed);
    } else {
      const ctx: HookContext = {
        event: decoded.event,
        rules: adapter.rules,
        raw: decoded.payload ?? raw,
        claims: options.claims ?? {},
        ...(options.identity ? { identity: options.identity } : {}),
      };
      const budgetMs = options.budgetMs ?? 0;
      if (budgetMs > 0 && !UNBUDGETED.includes(decoded.event.kind)) {
        const ran = await runBudgeted(pipeline, ctx, budgetMs, adapter.id, onError, verdict);
        reply = ran.reply;
        budgetExhausted = ran.budgetExhausted;
      } else {
        reply = verdict.replied(ctx.event, await pipeline.run(ctx, verdict.faults(ctx.event)));
      }
    }
  } catch (err) {
    onError(`decode or pipeline failed (${adapter.id})`, err);
    if (!decoded.event) verdict.note(UnansweredReason.NotDecoded);
    reply = verdict.noReply(decoded.event, UnansweredReason.PipelineFailed);
  }
  let encoded = tryEncode(adapter, reply, raw, onError);
  const fallback = encoded ? null : verdict.fallback(decoded.event);
  if (fallback) {
    encoded = tryEncode(adapter, fallback, raw, onError);
    if (encoded) reply = fallback;
  }
  if (!encoded) verdict.note(UnansweredReason.NotEncoded);
  return { harness: adapter.id, body: encoded ? encoded.body : {}, decoded, common, reply, budgetExhausted, unanswered: verdict.reason };
}
