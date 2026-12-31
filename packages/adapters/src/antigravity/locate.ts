import { join } from "node:path";
import { Dir } from "../constants.ts";
import { listFiles, newestFirst, statFiles } from "../core/fs.ts";
import { adapterEnv, type AdapterEnv } from "../env.ts";
import { AntigravityDir, AntigravityFile } from "./constants.ts";

const SAFE_SESSION_ID = /^[A-Za-z0-9._-]+$/;

export function isValidAntigravitySessionId(sessionId: string): boolean {
  return (
    sessionId.length > 0 &&
    sessionId !== "." &&
    !sessionId.includes("..") &&
    !sessionId.includes("/") &&
    !sessionId.includes("\\") &&
    !sessionId.includes("\0") &&
    SAFE_SESSION_ID.test(sessionId)
  );
}

export interface LocatedAntigravityTranscript {
  readonly path: string;
  readonly mtimeMs: number;
}

export function antigravityRoots(env: AdapterEnv = adapterEnv()): readonly string[] {
  return [
    join(env.home, Dir.Gemini, AntigravityDir.Cli),
    join(env.home, Dir.Gemini, AntigravityDir.App),
    join(env.home, Dir.Gemini, AntigravityDir.Ide),
  ];
}

export function antigravityBrainRoots(env: AdapterEnv = adapterEnv()): readonly string[] {
  return antigravityRoots(env).map((root) => join(root, AntigravityDir.Brain));
}

export function locateAntigravityTranscript(
  conversationId: string,
  roots: readonly string[] = antigravityBrainRoots(),
): LocatedAntigravityTranscript | null {
  if (!isValidAntigravitySessionId(conversationId)) {
    return null;
  }
  const candidates = roots.map((root) =>
    join(root, conversationId, AntigravityDir.SystemGenerated, AntigravityDir.Logs, AntigravityFile.Transcript),
  );
  const newest = newestFirst(statFiles(candidates))[0];
  return newest === undefined ? null : { path: newest.path, mtimeMs: newest.mtimeMs };
}

export function listAntigravityTranscripts(
  roots: readonly string[] = antigravityBrainRoots(),
  options: { readonly sinceMs?: number } = {},
): string[] {
  const floor = options.sinceMs ?? Number.NEGATIVE_INFINITY;
  const found = roots.flatMap((root) => listFiles(root, (name) => name === AntigravityFile.Transcript));
  return newestFirst(statFiles(found))
    .filter((file) => file.mtimeMs >= floor)
    .map((file) => file.path);
}
