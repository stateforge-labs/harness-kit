import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { TranscriptStore } from "../agent/types.ts";
import { Dir } from "../constants.ts";
import type { RunFailure } from "../core/failure.ts";
import { fail, ok, type Result } from "../core/result.ts";
import { parseRow, str } from "../core/rows.ts";
import { AntigravityDir, AntigravityFile, AntigravityMessage } from "./constants.ts";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const DB_FIELD = "snapshot";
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

function containedChildPath(parentDir: string, entry: string): string {
  const base = resolve(parentDir);
  const target = resolve(base, entry);
  const rel = relative(base, target);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel) || rel.includes("/") || rel.includes("\\")) {
    throw new RangeError(AntigravityMessage.InvalidSessionId);
  }
  return target;
}

export function antigravityConversationsDir(homeDir: string): string {
  return join(homeDir, Dir.Gemini, AntigravityDir.Cli, AntigravityDir.Conversations);
}

export function antigravityConversationDbPath(homeDir: string, sessionId: string): string {
  if (!isValidAntigravitySessionId(sessionId)) {
    throw new RangeError(AntigravityMessage.InvalidSessionId);
  }
  return containedChildPath(antigravityConversationsDir(homeDir), `${sessionId}${AntigravityFile.ConversationExt}`);
}

export function antigravityBrainDir(homeDir: string, sessionId: string): string {
  if (!isValidAntigravitySessionId(sessionId)) {
    throw new RangeError(AntigravityMessage.InvalidSessionId);
  }
  return containedChildPath(join(homeDir, Dir.Gemini, AntigravityDir.Cli, AntigravityDir.Brain), sessionId);
}

export function antigravityProjectKey(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9._-]/g, "-");
}

export async function hydrateAntigravitySession(
  store: TranscriptStore,
  cwd: string,
  homeDir: string,
  sessionId: string,
): Promise<Result<boolean, RunFailure>> {
  if (!isValidAntigravitySessionId(sessionId)) {
    return fail({ kind: "invalid-config", message: AntigravityMessage.InvalidSessionId, field: "sessionId" });
  }
  const dbPath = antigravityConversationDbPath(homeDir, sessionId);
  const loaded = await Promise.resolve()
    .then(() => store.load({ projectKey: antigravityProjectKey(cwd), sessionId }))
    .then(
      (entries) => ok(entries),
      () => fail<RunFailure>({ kind: "store-failed", message: AntigravityMessage.StoreFailed, reason: "load-rejected" }),
    );
  if (!loaded.ok) {
    return fail(loaded.failure);
  }
  const entries = loaded.value;
  if (entries === null || entries.length === 0) {
    return ok(false);
  }
  const last = entries[entries.length - 1]!;
  const row = parseRow(last.json);
  const b64 = row === null ? null : str(row[DB_FIELD]);
  if (b64 === null) {
    return ok(false);
  }
  const dir = antigravityConversationsDir(homeDir);
  await mkdir(dir, { recursive: true, mode: DIR_MODE });
  await writeFile(dbPath, Buffer.from(b64, "base64"), { mode: FILE_MODE });
  return ok(true);
}

export async function persistAntigravitySession(
  store: TranscriptStore,
  cwd: string,
  homeDir: string,
  sessionId: string,
  uuid: string,
): Promise<Result<boolean, RunFailure>> {
  if (!isValidAntigravitySessionId(sessionId)) {
    return fail({ kind: "invalid-config", message: AntigravityMessage.InvalidSessionId, field: "sessionId" });
  }
  const bytes = await readFile(antigravityConversationDbPath(homeDir, sessionId)).then(
    (data) => data,
    () => null,
  );
  if (bytes === null) {
    return ok(false);
  }
  const entry = { uuid, json: JSON.stringify({ [DB_FIELD]: bytes.toString("base64") }) };
  return Promise.resolve()
    .then(() => store.append({ projectKey: antigravityProjectKey(cwd), sessionId }, [entry]))
    .then(
      () => ok(true),
      () => fail<RunFailure>({ kind: "store-failed", message: AntigravityMessage.StoreFailed, reason: "append-rejected" }),
    );
}

export async function removeAntigravityBrain(homeDir: string, sessionId: string): Promise<void> {
  await rm(antigravityBrainDir(homeDir, sessionId), { recursive: true, force: true });
}
