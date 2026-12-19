// The relay port is not held by this user's units (G13 review F1). Loaded only then: the key is replaced (the old one may be known to
// whoever listens), the state is recorded so the next refresh asks for no `http` hook, the refresh is made due, and the session gets one notice.
import { randomBytes } from "node:crypto";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installEnv, type EnvSource } from "../../src/env.ts";
import { recordLoginNeeded } from "../agent/login-needed.ts";
import { relayConfig } from "../agent/relay.ts";
import { forceRefresh } from "../opencode/refresh-due.ts";
import { noticeOnce, type AgentSettings } from "../shim/agent-files.ts";

export const RELAY_UNTRUSTED_FILE = "relay-untrusted";
const STATE_DIR = "harness-hooks";
const KEY_BYTES = 32;
const FILE_MODE = 0o600;

export const relayUntrustedFile = (source: EnvSource): string => join(installEnv(source).stateHome, STATE_DIR, RELAY_UNTRUSTED_FILE);

function rotateKey(file: string): void {
  if (!existsSync(file)) return;
  const tmp = `${file}.rotate.${process.pid}`;
  writeFileSync(tmp, `${randomBytes(KEY_BYTES).toString("hex")}\n`, { mode: FILE_MODE, flag: "w" });
  renameSync(tmp, file);
}

export async function untrusted(body: string, agent: AgentSettings, port: number, reason: string, source: EnvSource): Promise<string | undefined> {
  try {
    rotateKey(relayConfig(source).keyFile);
  } catch {
    // an unwritable key directory must not stop the hook
  }
  await recordLoginNeeded(relayUntrustedFile(source), reason);
  forceRefresh(source);
  let session: string | undefined;
  try {
    const payload: unknown = JSON.parse(body);
    session = typeof payload === "object" && payload !== null && typeof (payload as Record<string, unknown>).session_id === "string" ? ((payload as Record<string, unknown>).session_id as string) : undefined;
  } catch {
    session = undefined;
  }
  if (!noticeOnce(agent, "claude-relay", session)) return undefined;
  const why = reason === "listener_other_uid" ? "belongs to another user" : "is not held by your harness-hooks socket unit";
  return `harness-hooks: the loopback port ${port} ${why}. The relay key was replaced and the Claude tool hooks switch to the binary at the next refresh.`;
}
