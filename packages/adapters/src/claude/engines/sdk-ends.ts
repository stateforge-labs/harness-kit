import type { RunFailure } from "../../core/failure.ts";
import { num, obj, str, type Row } from "../../core/rows.ts";
import { SdkApiError, SdkField, SdkMessage, SdkRateStatus, SdkStatus } from "./sdk-constants.ts";

/** An account the maker has closed for now, and when it opens again if the maker said so. */
export interface Rejection {
  readonly opensAt: string | null;
}

/** What the stream said about a refusal before the run ended: the typed error of the last answer, and a closed account. */
export interface RefusalSignals {
  readonly apiError: string | null;
  readonly rejection: Rejection | null;
}

const MILLIS_PER_SECOND = 1000;

function timeOf(seconds: number | null): string | null {
  if (seconds === null) return null;
  const at = new Date(seconds * MILLIS_PER_SECOND);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

/** The closed account a rate limit event reports, or null when it only warns. */
export function rejectionOf(row: Row): Rejection | null {
  const info = obj(row[SdkField.RateLimitInfo]);
  if (str(info[SdkField.Status]) !== SdkRateStatus.Rejected) return null;
  return { opensAt: timeOf(num(info[SdkField.ResetsAt])) };
}

const isUntyped = (apiError: string | null): boolean => apiError === null || apiError === SdkApiError.Unknown;

/** The end that a refusal of the model API gets a name of its own for, or null. */
export function refusedEnd(status: number | null, { apiError, rejection }: RefusalSignals): RunFailure | null {
  if (apiError === SdkApiError.Billing || status === SdkStatus.PaymentRequired) {
    return { kind: "no-credit", message: SdkMessage.NoCredit };
  }
  if (apiError === SdkApiError.RateLimit || status === SdkStatus.TooManyRequests) {
    return { kind: "limit-reached", message: SdkMessage.LimitReached, opensAt: rejection?.opensAt ?? null };
  }
  if (apiError === SdkApiError.Overloaded || status === SdkStatus.Overloaded) {
    return { kind: "overloaded", message: SdkMessage.Overloaded };
  }
  return rejection !== null && isUntyped(apiError) ? { kind: "limit-reached", message: SdkMessage.LimitReached, opensAt: rejection.opensAt } : null;
}
