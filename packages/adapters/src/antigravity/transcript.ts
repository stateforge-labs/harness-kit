import { basename } from "node:path";
import { LocatorKey, TranscriptPath } from "../constants.ts";
import type { TranscriptFacts } from "../core/harness-facts.ts";
import { ANTIGRAVITY_BINARY } from "./id.ts";

const BRAIN_UUID = /\/brain\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//i;

function ownsPath(path: string): boolean {
  const isAntigravityDir =
    path.includes(TranscriptPath.AntigravityCliDir) ||
    path.includes(TranscriptPath.AntigravityAppDir) ||
    path.includes(TranscriptPath.AntigravityIdeDir);
  return isAntigravityDir && basename(path) === TranscriptPath.AntigravityTranscriptFile;
}

function sessionIdOfPath(path: string): string | null {
  if (!ownsPath(path)) {
    return null;
  }
  return BRAIN_UUID.exec(path)?.[1] ?? null;
}

export const ANTIGRAVITY_TRANSCRIPT: TranscriptFacts = {
  binary: ANTIGRAVITY_BINARY,
  locatorKey: LocatorKey.Cwd,
  takesCompactGuidance: false,
  ownsPath,
  sessionIdOfPath,
};
