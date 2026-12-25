import { authRejected, limitReached, noCredit, overloaded } from "../../../agent/ends.ts";
import { UnavailableReason, type RunFailure } from "../../../core/failure.ts";
import { num, obj, str, type Row } from "../../../core/rows.ts";
import { FailedReason, Retry } from "./constants.ts";
import { ModelError, RunMessage } from "./parent-constants.ts";
import type { FailedMessage } from "./protocol.ts";

export const cancelled = (): RunFailure => ({ kind: "cancelled", message: RunMessage.Cancelled });

export const unavailable = (message: string, reason: UnavailableReason = UnavailableReason.SpawnFailed): RunFailure => ({ kind: "unavailable", message, reason });

export const unparsable = (reason: string): RunFailure => ({ kind: "unparsable", message: reason, reason });

export function exited(message: string, code: number | null, signal: string | null, stderrTail: string): RunFailure {
  return { kind: "exit", message, code, signal, stderrTail };
}

function refusedEnd(error: Row, detail: string, now: number): RunFailure | null {
  const waitMs = num(error["retryAfterMs"]);
  const opensAt = waitMs === null ? null : new Date(now + waitMs).toISOString();
  if (waitMs !== null && waitMs > Retry.MaxDelayMs) {
    return limitReached(opensAt);
  }
  const type = str(error["type"]);
  if (type === ModelError.Auth) {
    return authRejected(detail);
  }
  if (type === ModelError.Quota) {
    return noCredit();
  }
  if (type === ModelError.RateLimit) {
    return limitReached(opensAt);
  }
  return num(error["status"]) === ModelError.OverloadedStatus ? overloaded() : null;
}

/** The failure of the run for what the child calls a failure. */
export function failureOf(said: FailedMessage, redact: (text: string) => string, now: number): RunFailure {
  const detail = redact(said.message);
  const refused = said.reason === FailedReason.Execution ? refusedEnd(obj(said.error), detail, now) : null;
  if (refused !== null) {
    return refused;
  }
  if (said.reason === FailedReason.Start || said.reason === FailedReason.Setup) {
    return unavailable(detail);
  }
  if (said.reason === FailedReason.ForeignRequest) {
    return unavailable(detail, UnavailableReason.InternalError);
  }
  if (said.reason === FailedReason.Protocol) {
    return unparsable(detail);
  }
  const messages: Partial<Record<FailedReason, string>> = { [FailedReason.Interrupted]: RunMessage.Interrupted, [FailedReason.Stream]: RunMessage.StreamBroken };
  return exited(messages[said.reason] ?? RunMessage.RunFailed, null, null, detail);
}
