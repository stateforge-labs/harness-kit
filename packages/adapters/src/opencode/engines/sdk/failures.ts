import { UnavailableReason, type RunFailure } from "../../../core/failure.ts";
import { FailedReason } from "./constants.ts";
import { RunMessage } from "./parent-constants.ts";
import type { FailedMessage } from "./protocol.ts";

export const cancelled = (): RunFailure => ({ kind: "cancelled", message: RunMessage.Cancelled });

export const unavailable = (message: string, reason: UnavailableReason = UnavailableReason.SpawnFailed): RunFailure => ({ kind: "unavailable", message, reason });

export const unparsable = (reason: string): RunFailure => ({ kind: "unparsable", message: reason, reason });

export function exited(message: string, code: number | null, signal: string | null, stderrTail: string): RunFailure {
  return { kind: "exit", message, code, signal, stderrTail };
}

/** The failure of the run for what the child calls a failure. */
export function failureOf(said: FailedMessage, redact: (text: string) => string): RunFailure {
  const detail = redact(said.message);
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
