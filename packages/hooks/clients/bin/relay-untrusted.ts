// The relay port is not held by this user's units (G13 review F1). Loaded only then.
// - Another user holds it: the key is replaced (the old one may be known to whoever listens), the state is recorded so the next refresh
//   asks for no `http` hook, the refresh is made due, and the session gets one notice that says to restart the open sessions.
// - Nobody holds it: the first sighting only records the time and starts the relay socket unit once, detached (a unit that was only
//   restarting heals itself). A later sighting at least RELAY_NONE_PERSISTENT_MS after the first, still with no listener, records the
//   state (`none-persistent`) and shows the notice. No key is replaced: nobody has seen it.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EnvVar, installEnv, type EnvSource } from "../../src/env.ts";
import { relayConfig } from "../agent/relay.ts";
import { forceRefresh } from "../opencode/refresh-due.ts";
import { noticeOnce, type AgentSettings } from "../shim/agent-files.ts";

export const RELAY_UNTRUSTED_FILE = "relay-untrusted";
export const RELAY_SEEN_NONE_FILE = "relay-seen-none";
const STATE_DIR = "harness-hooks";
const KEY_BYTES = 32;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
/** A port with no listener is a state of the relay only when a sighting this much later still finds none. */
export const RELAY_NONE_PERSISTENT_MS = 10 * 60_000;
const UNIT_PATTERN = /^[A-Za-z0-9._-]{1,64}\.socket$/;
const MS_PER_MINUTE = 60_000;
const MS_PER_S = 1000;

export type PortOwner = "none" | "other";

export const relayUntrustedFile = (source: EnvSource): string => join(installEnv(source).stateHome, STATE_DIR, RELAY_UNTRUSTED_FILE);
export const relaySeenNoneFile = (source: EnvSource): string => join(installEnv(source).stateHome, STATE_DIR, RELAY_SEEN_NONE_FILE);

function writeSmall(file: string, text: string): void {
  try {
    mkdirSync(join(file, ".."), { recursive: true, mode: DIR_MODE });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, text, { mode: FILE_MODE, flag: "w" });
    renameSync(tmp, file);
  } catch {
    // an unwritable state directory must not stop the hook
  }
}

function rotateKey(file: string): void {
  if (!existsSync(file)) return;
  const tmp = `${file}.rotate.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, `${randomBytes(KEY_BYTES).toString("hex")}\n`, { mode: FILE_MODE, flag: "wx" });
  renameSync(tmp, file);
}

/** `<reason> <epoch seconds>`: install.sh reads it, and drops it after RELAY_STATE_TTL_S. */
function recordState(source: EnvSource, reason: string): void {
  writeSmall(relayUntrustedFile(source), `${reason} ${Math.floor(Date.now() / MS_PER_S)}\n`);
}

function startUnitOnce(source: EnvSource): void {
  const unit = source[EnvVar.RelayUnit] ?? "";
  if (!UNIT_PATTERN.test(unit)) return;
  try {
    const child = spawn("systemctl", ["--user", "start", unit], { stdio: "ignore", detached: true }) as unknown as { on(event: string, fn: () => void): void; unref(): void };
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // no systemctl: nothing to start
  }
}

function sessionOf(body: string): string | undefined {
  try {
    const payload: unknown = JSON.parse(body);
    return typeof payload === "object" && payload !== null && typeof (payload as Record<string, unknown>).session_id === "string" ? ((payload as Record<string, unknown>).session_id as string) : undefined;
  } catch {
    return undefined;
  }
}

export async function untrusted(body: string, agent: AgentSettings, port: number, owner: PortOwner, source: EnvSource): Promise<string | undefined> {
  if (owner === "none") {
    const seen = relaySeenNoneFile(source);
    let since = 0;
    try {
      since = Number(readFileSync(seen, "utf8").trim());
    } catch {
      since = 0;
    }
    if (!(since > 0)) {
      writeSmall(seen, `${Date.now()}\n`);
      startUnitOnce(source);
      return undefined;
    }
    const minutes = Math.floor((Date.now() - since) / MS_PER_MINUTE);
    if (Date.now() - since < RELAY_NONE_PERSISTENT_MS) return undefined;
    recordState(source, "none-persistent");
    forceRefresh(source);
    if (!noticeOnce(agent, "claude-relay", sessionOf(body))) return undefined;
    return `harness-hooks: nothing has held the loopback port ${port} for ${minutes} minutes (your harness-hooks relay socket unit does not). The Claude tool hooks switch to the binary at the next refresh.`;
  }
  try {
    rotateKey(relayConfig(source).keyFile);
  } catch {
    // an unwritable key directory must not stop the hook
  }
  recordState(source, "other");
  forceRefresh(source);
  if (!noticeOnce(agent, "claude-relay", sessionOf(body))) return undefined;
  return `harness-hooks: the loopback port ${port} belongs to another user. The relay key was replaced and the Claude tool hooks switch to the binary at the next refresh. Restart the open Claude sessions: they still hold the old key.`;
}
