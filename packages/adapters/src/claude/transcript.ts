import { basename } from "node:path";
import { LocatorKey, TranscriptPath } from "../constants.ts";
import type { TranscriptFacts } from "../core/harness-facts.ts";
import { ClaudeFile } from "./constants.ts";
import { CLAUDE_BINARY } from "./launch.ts";

function sessionIdOfPath(path: string): string | null {
  const name = basename(path);
  if (!name.endsWith(ClaudeFile.Transcript)) {
    return null;
  }
  const id = name.slice(0, -ClaudeFile.Transcript.length);
  return id === "" ? null : id;
}

export const CLAUDE_TRANSCRIPT: TranscriptFacts = {
  binary: CLAUDE_BINARY,
  locatorKey: LocatorKey.Session,
  takesCompactGuidance: true,
  ownsPath: (path) => path.includes(TranscriptPath.ClaudeProjects),
  sessionIdOfPath,
};
