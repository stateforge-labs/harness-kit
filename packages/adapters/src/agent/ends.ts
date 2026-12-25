import type { RunFailure } from "../core/failure.ts";
import { EndMessage } from "./constants.ts";

export const authRejected = (stderrTail: string): RunFailure => ({ kind: "auth-rejected", message: EndMessage.AuthRejected, stderrTail });

export const noCredit = (): RunFailure => ({ kind: "no-credit", message: EndMessage.NoCredit });

export const limitReached = (opensAt: string | null): RunFailure => ({ kind: "limit-reached", message: EndMessage.LimitReached, opensAt });

export const overloaded = (): RunFailure => ({ kind: "overloaded", message: EndMessage.Overloaded });

export const maxTurnsReached = (turns: number): RunFailure => ({ kind: "max-turns", message: EndMessage.MaxTurns, turns });

export const noStructuredOutput = (): RunFailure => ({ kind: "no-output", message: EndMessage.NoStructured });
