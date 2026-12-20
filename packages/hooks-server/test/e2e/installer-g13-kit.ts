import { expect } from "bun:test";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_VERSION, CODEX_VERSION, binary, bundleWithBinary, setVersion } from "./installer-binary-kit.ts";
import { install as installRaw, makeMachine, sh, workingUserManager, type Front, type Machine } from "./installer-kit.ts";

// Helpers of the installer-g13-*.test.ts files (G13 C4, C6), moved without change out of the one file they were in.

export const install: typeof installRaw = async (...args) => {
  const r = await installRaw(...args);
  if (r.code !== 0) console.log(`INSTALL FAILED (${r.code}): ${r.stderr}`);
  return r;
};

export async function machineFor(front: Front, serial = 1, env: (m: Machine) => Record<string, string> = (m) => m.env): Promise<Machine> {
  const m = makeMachine(["claude", "codex"]);
  setVersion(m, "claude", CLAUDE_VERSION);
  setVersion(m, "codex", CODEX_VERSION);
  await front.plug(bundleWithBinary(serial));
  // A user manager that answers: the client reports `manager=systemd`, so the server may choose `http` hooks (F1).
  workingUserManager(m);
  m.env = env(m);
  return m;
}
export const stateOf = (m: Machine) => m.stateDir;
export const read = (path: string) => readFileSync(path, "utf8");
export const clientEnv = (m: Machine) => read(join(m.confDir, "client.env"));
export const keyFile = (m: Machine) => join(m.confDir, "relay.key");
export const claudeHooks = (m: Machine) => JSON.parse(read(join(stateOf(m), "rendered", "claude-marketplace", "harness-hooks", "hooks", "hooks.json"))).hooks as Record<string, { matcher?: string; hooks: Record<string, unknown>[] }[]>;
export const handler = (m: Machine, event: string) => claudeHooks(m)[event]![0]!.hooks[0]!;
export const modeOf = (path: string) => statSync(path).mode & 0o777;

export const squatter = (port = 0) => Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {}, open() {} } });
export const aotTools = (m: Machine) => {
  for (const event of ["SubagentStart", "PreToolUse", "PostToolUse", "SubagentStop"]) {
    expect(handler(m, event)).toEqual({ type: "command", command: `${stateOf(m)}/current/bin/harness-hooks`, args: ["hook", "claude", event], timeout: 10 });
  }
};

export const HEAD = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
/** The TCP table the install helper and the hook binary read: the port is a listener of `uid` (a second uid is not available on this host). */
export const setTable = (dir: string, port: string | number | undefined, uid: number): void => {
  const row = port === undefined ? "" : `   0: 0100007F:${Number(port).toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A 00000000:00000000 00:00000000 00000000 ${uid}        0 1 1 0 100 0 0 10 0\n`;
  writeFileSync(join(dir, "tcp"), HEAD + row);
  writeFileSync(join(dir, "tcp6"), HEAD);
};
export const stateDirOf = (m: Machine) => join(m.home, ".local", "state", "harness-hooks");
export const untrustedFile = (m: Machine) => join(stateDirOf(m), "relay-untrusted");
export const seenNoneFile = (m: Machine) => join(stateDirOf(m), "relay-seen-none");
export const portOf = (m: Machine) => clientEnv(m).match(/^HOOK_RELAY_PORT=(\d+)$/m)![1]!;
export const sessionStart = (m: Machine, env: Record<string, string>, session: string) =>
  Bun.spawnSync([join(stateOf(m), "current", "bin", "harness-hooks"), "hook", "claude", "SessionStart"], { env, stdin: Buffer.from(JSON.stringify({ hook_event_name: "SessionStart", session_id: session })), stdout: "pipe", stderr: "pipe" });
export const refreshRun = (m: Machine, env: Record<string, string> = m.env) => sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], env);
export const queriesOf = (front: Front) => front.queries.map((q) => /manager=(\w+)/.exec(q)?.[1]);
