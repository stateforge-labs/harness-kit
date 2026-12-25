import { LocatorKey, TranscriptPath } from "../constants.ts";
import type { TranscriptFacts } from "../core/harness-facts.ts";
import { OPENCODE_BINARY } from "./launch.ts";

function ownsPath(path: string): boolean {
  return path.endsWith(TranscriptPath.OpenCodeDb) || path.includes(`${TranscriptPath.OpenCodeDb}${TranscriptPath.OpenCodeSeparator}`);
}

function sessionIdOfPath(path: string): string | null {
  const at = path.lastIndexOf(TranscriptPath.OpenCodeSeparator);
  if (at < 0) {
    return null;
  }
  const id = path.slice(at + TranscriptPath.OpenCodeSeparator.length);
  return id === "" ? null : id;
}

export const OPENCODE_TRANSCRIPT: TranscriptFacts = {
  binary: OPENCODE_BINARY,
  locatorKey: LocatorKey.Cwd,
  takesCompactGuidance: false,
  ownsPath,
  sessionIdOfPath,
};
