import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CLAUDE_VERSION, CODEX_VERSION, bundleWithBinary, prepareBinary, setVersion } from "./installer-binary-kit.ts";
import { USER_MANAGER_COMMANDS, cleanupAll, install, makeMachine, sh, startFront, temp, type Machine } from "./installer-kit.ts";

// G13 contract C10, live: the real `systemctl --user` of this machine. Off unless HOOK_TEST_SYSTEMD_USER=1, because it starts and removes
// user units (with a unique name prefix and a unique port, so the machine's own harness-hooks units are never touched).

const LIVE = process.env.HOOK_TEST_SYSTEMD_USER === "1";
if (!LIVE) console.log("skipped: installer-units-live.test.ts runs the real `systemctl --user`; set HOOK_TEST_SYSTEMD_USER=1 to enable it");

const SERVICE_START_WAIT_MS = 15_000;
const PREFIX = `hh-test-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const AGENT_SOCKET = `${PREFIX}-agent.socket`;
const RELAY_SOCKET = `${PREFIX}-relay.socket`;
const AGENT_SERVICE = `${PREFIX}-agent.service`;
const WARM_SERVICE = `${PREFIX}-warm.service`;
/** The directory the user manager reads: the units must be there, so the live test writes them into the real user config dir. */
const UNIT_DIR = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user");
const DROP_IN = join(UNIT_DIR, `${AGENT_SERVICE}.d`);

const systemctl = (...args: string[]): { code: number; out: string } => {
  const r = Bun.spawnSync(["systemctl", "--user", ...args], { stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode ?? 1, out: r.stdout.toString().trim() };
};

function freePort(): number {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  return port;
}

/** Stops, disables and removes every unit of this test's prefix. Guarded: only names that start with the unique prefix. */
function cleanUnits(): void {
  if (!PREFIX.startsWith("hh-test-")) return;
  systemctl("disable", "--now", AGENT_SOCKET, RELAY_SOCKET, WARM_SERVICE);
  systemctl("stop", AGENT_SERVICE);
  for (const name of [AGENT_SOCKET, RELAY_SOCKET, AGENT_SERVICE, WARM_SERVICE]) rmSync(join(UNIT_DIR, name), { force: true });
  rmSync(DROP_IN, { recursive: true, force: true });
  systemctl("daemon-reload");
  systemctl("reset-failed", AGENT_SOCKET, RELAY_SOCKET, AGENT_SERVICE, WARM_SERVICE);
}

afterAll(async () => {
  if (LIVE) cleanUnits();
  await cleanupAll();
});
beforeAll(async () => {
  if (LIVE) await prepareBinary();
}, 120_000);

describe.skipIf(!LIVE)("e2e live: socket activation with the real systemctl --user (C10)", () => {
  test("install enables the sockets, a connection to the relay port starts the service, --uninstall leaves no trace", async () => {
    expect(systemctl("show-environment").code).toBe(0);
    const front = await startFront();
    const m: Machine = makeMachine(["claude", "codex"]);
    setVersion(m, "claude", CLAUDE_VERSION);
    setVersion(m, "codex", CODEX_VERSION);
    await front.plug(bundleWithBinary(1));
    for (const name of USER_MANAGER_COMMANDS) rmSync(join(m.bin, name), { force: true });
    // The machine's runtime dir is a sandbox (its agent is on demand there); the real systemctl needs the real one to find the user manager.
    const realRuntime = process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 0}`;
    const real = Bun.which("systemctl", { PATH: "/usr/bin:/bin" });
    expect(real).not.toBeNull();
    writeFileSync(join(m.bin, "systemctl"), `#!/bin/sh\nXDG_RUNTIME_DIR=${realRuntime} exec ${real} "$@"\n`);
    chmodSync(join(m.bin, "systemctl"), 0o755);
    const port = freePort();
    // The machine keeps its client.env and relay key in the sandbox; only the units go to the real user manager.
    const clientEnv = join(m.confDir, "client.env");
    writeFileSync(clientEnv, `HOOK_RELAY_PORT=${port}\n`, { mode: 0o600 });
    m.env = { ...m.env, HOOK_SYSTEMD_USER_DIR: UNIT_DIR, HOOK_CLIENT_ENV: clientEnv, HOOK_RELAY_KEY_FILE: join(m.confDir, "relay.key"), HOOK_UNIT_PREFIX: PREFIX };

    const r = await install(front, m);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    for (const name of [AGENT_SOCKET, RELAY_SOCKET, AGENT_SERVICE, WARM_SERVICE]) expect(statSync(join(UNIT_DIR, name)).mode & 0o777).toBe(0o600);
    // the start-up unit is enabled (it starts with the user manager) but did not run at install
    expect(systemctl("is-enabled", WARM_SERVICE).out).toBe("enabled");
    expect(readFileSync(join(UNIT_DIR, RELAY_SOCKET), "utf8")).toContain(`ListenStream=127.0.0.1:${port}\n`);
    expect(systemctl("is-active", AGENT_SOCKET).out).toBe("active");
    expect(systemctl("is-active", RELAY_SOCKET).out).toBe("active");
    expect(systemctl("is-enabled", AGENT_SOCKET).out).toBe("enabled");
    expect(systemctl("is-active", AGENT_SERVICE).out).not.toBe("active");

    // The service runs in its own sandbox: its own runtime dir (not the machine's real one), the sandbox client.env and key.
    const runtime = temp("installer-live-run");
    chmodSync(runtime, 0o700);
    mkdirSync(DROP_IN, { recursive: true });
    const env = { HOME: m.home, XDG_RUNTIME_DIR: runtime, HOOK_CLIENT_ENV: clientEnv, HOOK_RELAY_KEY_FILE: join(m.confDir, "relay.key"), HOOK_TEST_SEAMS: "1", HOOK_RELAY_PEER_CHECK: "off", HOOK_TOKEN_STORE: "file", HOOK_AGENT_IDLE_S: "5" };
    writeFileSync(join(DROP_IN, "test.conf"), `[Service]\n${Object.entries(env).map(([k, v]) => `Environment=${k}=${v}`).join("\n")}\n`);
    expect(systemctl("daemon-reload").code).toBe(0);

    const check = await sh([join(m.stateDir, "current", "install.sh"), "--check"], m.env);
    expect({ code: check.code, stdout: check.stdout }).toMatchObject({ code: 0 });
    expect(check.stdout).toContain(`ok: socket ${AGENT_SOCKET} is active`);
    expect(check.stdout).toContain(`ok: socket ${RELAY_SOCKET} is active`);

    // The prefix seam moves the unit's socket to %t/<prefix>; point it at the path the sandboxed agent serves, and put the file back before --uninstall.
    const agentSocketUnit = join(UNIT_DIR, AGENT_SOCKET);
    const renderedSocketUnit = readFileSync(agentSocketUnit, "utf8");
    writeFileSync(agentSocketUnit, renderedSocketUnit.replace(/^ListenStream=.*$/m, `ListenStream=${join(runtime, "harness-hooks", "agent.sock")}`), { mode: 0o600 });
    expect(systemctl("daemon-reload").code).toBe(0);
    expect(systemctl("restart", AGENT_SOCKET).code).toBe(0);

    let answer = "";
    const client = await Bun.connect({
      hostname: "127.0.0.1",
      port,
      socket: {
        open(sock) {
          sock.write(`POST /hook/claude HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 2\r\nContent-Type: application/json\r\n\r\n{}`);
        },
        data(_sock, chunk) {
          answer += Buffer.from(chunk).toString("latin1");
        },
        close() {},
        error() {},
      },
    });
    await Bun.sleep(1_500);
    client.end();
    // The connection made systemd start the service, whatever the agent of this tree does with the inherited sockets.
    const end = Date.now() + SERVICE_START_WAIT_MS;
    let started = "";
    while (!started && Date.now() < end) {
      started = systemctl("show", AGENT_SERVICE, "-p", "ExecMainStartTimestamp", "--value").out;
      if (!started) await Bun.sleep(100);
    }
    expect(started).not.toBe("");
    // The agent serves the inherited sockets: this request has no key, so 403.
    expect(answer.startsWith("HTTP/1.1 403")).toBe(true);
    expect(systemctl("show", AGENT_SERVICE, "-p", "Result", "--value").out).toBe("success");

    rmSync(DROP_IN, { recursive: true, force: true });
    writeFileSync(agentSocketUnit, renderedSocketUnit, { mode: 0o600 });
    expect(systemctl("daemon-reload").code).toBe(0);
    const gone = await sh([join(m.stateDir, "current", "install.sh"), "--uninstall", "--apply"], m.env);
    expect({ code: gone.code, stderr: gone.stderr }).toEqual({ code: 0, stderr: "" });
    for (const name of [AGENT_SOCKET, RELAY_SOCKET, AGENT_SERVICE, WARM_SERVICE]) expect(existsSync(join(UNIT_DIR, name))).toBe(false);
    expect(existsSync(DROP_IN)).toBe(false);
    expect(systemctl("list-units", "--all", "--no-legend", `${PREFIX}*`).out).toBe("");
    expect(systemctl("list-unit-files", "--no-legend", `${PREFIX}*`).out).toBe("");
    expect(systemctl("is-active", AGENT_SOCKET).out).not.toBe("active");
    expect(existsSync(m.stateDir)).toBe(false);
  }, 120_000);
});
