import { basename } from "node:path";
import { LocatorKey, TranscriptPath } from "../constants.ts";
import type { TranscriptFacts } from "../core/harness-facts.ts";
import { CODEX_BINARY } from "./exec.ts";
import { sessionIdOfRolloutPath } from "./rollout.ts";

function ownsPath(path: string): boolean {
  const isRollout = basename(path).startsWith(TranscriptPath.CodexRolloutPrefix);
  return isRollout && (path.includes(TranscriptPath.CodexSessionsDir) || path.includes(TranscriptPath.CodexHomeMarker));
}

export const CODEX_TRANSCRIPT: TranscriptFacts = {
  binary: CODEX_BINARY,
  locatorKey: LocatorKey.Cwd,
  takesCompactGuidance: false,
  ownsPath,
  sessionIdOfPath: sessionIdOfRolloutPath,
};
