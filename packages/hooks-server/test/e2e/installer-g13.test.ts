import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { CLAUDE_VERSION, CODEX_VERSION, OLD_CLAUDE_VERSION, PLATFORM, binary, bundleWithBinary, noRuntime, prepareBinary, setVersion, sha } from "./installer-binary-kit.ts";
import { BOOTSTRAP_SH, INSTALL_SH, buildBundle, cleanupAll, filesUnder, install as installRaw, installArgs, makeMachine, serialOf, sh, startFront, stopAgent, temp, workingUserManager, type Front, type Machine } from "./installer-kit.ts";

// G13 (contract C4, C6): install.sh negotiates with the server, installs the platform binary and renders the hook files per transport.
// The binary is the real one (contract C3), compiled here with the build's flags for this machine's platform.

afterAll(cleanupAll);
const install: typeof installRaw = async (...args) => {
  const r = await installRaw(...args);
  if (r.code !== 0) console.log(`INSTALL FAILED (${r.code}): ${r.stderr}`);
  return r;
};
beforeAll(prepareBinary, 120_000);

async function machineFor(front: Front, serial = 1, env: (m: Machine) => Record<string, string> = (m) => m.env): Promise<Machine> {
  const m = makeMachine(["claude", "codex"]);
  setVersion(m, "claude", CLAUDE_VERSION);
  setVersion(m, "codex", CODEX_VERSION);
  await front.plug(bundleWithBinary(serial));
  // A user manager that answers: the client reports `manager=systemd`, so the server may choose `http` hooks (F1).
  workingUserManager(m);
  m.env = env(m);
  return m;
}

const stateOf = (m: Machine) => m.stateDir;
const read = (path: string) => readFileSync(path, "utf8");
const clientEnv = (m: Machine) => read(join(m.confDir, "client.env"));
const keyFile = (m: Machine) => join(m.confDir, "relay.key");
const claudeHooks = (m: Machine) => JSON.parse(read(join(stateOf(m), "rendered", "claude-marketplace", "harness-hooks", "hooks", "hooks.json"))).hooks as Record<string, { matcher?: string; hooks: Record<string, unknown>[] }[]>;
const handler = (m: Machine, event: string) => claudeHooks(m)[event]![0]!.hooks[0]!;
const modeOf = (path: string) => statSync(path).mode & 0o777;

describe("e2e: install.sh negotiates and installs the binary (G13 C4, C6)", () => {
  test("with no node or bun on PATH: the binary is installed, client.env has HOOK_BIN and HOOK_RELAY_PORT and no HOOK_RUNTIME", async () => {
    const front = await startFront();
    const m = await machineFor(front, 1, noRuntime);
    expect(Bun.which("node", { PATH: m.env.PATH })).toBeNull();
    expect(Bun.which("bun", { PATH: m.env.PATH })).toBeNull();
    const r = await install(front, m);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    const bin = join(stateOf(m), "current", "bin", "harness-hooks");
    expect(statSync(bin).mode & 0o111).not.toBe(0);
    expect(Buffer.from(readFileSync(bin)).equals(Buffer.from(binary))).toBe(true);
    expect(existsSync(join(stateOf(m), "current", "bin", PLATFORM))).toBe(false);
    const env = clientEnv(m);
    expect(env).toContain(`HOOK_BIN=${bin}\n`);
    expect(env).toMatch(/^HOOK_RELAY_PORT=2[0-7][0-9]{3}$/m);
    expect(env).not.toContain("HOOK_RUNTIME");
    expect(read(join(stateOf(m), "negotiated"))).toContain(`os=${PLATFORM.split("-")[0]}&arch=${PLATFORM.split("-")[1]}&claude=${CLAUDE_VERSION}&codex=${CODEX_VERSION}`);
    expect(m.logged).toBe(true);
  });

  test("Claude hooks per transport: http with the key header and allowedEnvVars, SessionStart as the binary, never the shim", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    const port = clientEnv(m).match(/^HOOK_RELAY_PORT=(\d+)$/m)![1];
    const key = read(keyFile(m)).trim();
    for (const event of ["SubagentStart", "PreToolUse", "PostToolUse", "SubagentStop"]) {
      expect(handler(m, event)).toEqual({
        type: "http",
        url: `http://127.0.0.1:${port}/hook/claude`,
        timeout: 5,
        headers: { "x-harness-hooks-key": key, "x-hook-project": "$ENG_PROJECT", "x-hook-role": "$ENG_AGENT_ROLE" },
        allowedEnvVars: ["ENG_PROJECT", "ENG_AGENT_ROLE"],
      });
    }
    expect(handler(m, "SessionStart")).toEqual({ type: "command", command: `${stateOf(m)}/current/bin/harness-hooks`, args: ["hook", "claude", "SessionStart"], timeout: 10 });
    expect(claudeHooks(m).PreToolUse![0]!.matcher).toBe("Agent|Bash");
    const plugin = JSON.parse(read(join(stateOf(m), "rendered", "claude-marketplace", "harness-hooks", ".claude-plugin", "plugin.json"))) as { version: string };
    const hooksText = read(join(stateOf(m), "rendered", "claude-marketplace", "harness-hooks", "hooks", "hooks.json"));
    expect(plugin.version).toBe(`0.4.0-${sha(hooksText).slice(0, 12)}`);
    const dir = join(stateOf(m), "rendered", "claude-marketplace");
    expect(modeOf(dir)).toBe(0o700);
    for (const file of filesUnder(dir)) expect(modeOf(file)).toBe(0o600);
  });

  test("Codex gets the binary as the command for every event", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    const hooks = JSON.parse(read(join(m.home, ".codex", "hooks.json"))).hooks as Record<string, { hooks: { command: string }[] }[]>;
    const events = Object.keys(hooks);
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) expect(hooks[event]![0]!.hooks[0]!.command).toBe(`${stateOf(m)}/current/bin/harness-hooks hook codex ${event}`);
  });

  test("the relay key is made once with mode 0600 and never printed; the port is kept across a refresh", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    const r = await install(front, m);
    expect(r.code).toBe(0);
    const key = read(keyFile(m));
    expect(key).toMatch(/^[0-9a-f]{64}\n$/);
    expect(modeOf(keyFile(m))).toBe(0o600);
    expect(r.stdout + r.stderr).not.toContain(key.trim());
    const port = clientEnv(m).match(/^HOOK_RELAY_PORT=(\d+)$/m)![1];
    const again = await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env);
    expect(again.code).toBe(0);
    expect(again.stdout + again.stderr).not.toContain(key.trim());
    expect(read(keyFile(m))).toBe(key);
    expect(clientEnv(m)).toContain(`HOOK_RELAY_PORT=${port}\n`);
    // the key is in no other file than the key file and the rendered hooks
    for (const file of filesUnder(m.home)) {
      if (file === keyFile(m) || file.startsWith(join(stateOf(m), "rendered", "claude-marketplace"))) continue;
      expect({ file, found: readFileSync(file).toString("latin1").includes(key.trim()) }).toEqual({ file, found: false });
    }
  });

  test("--refresh negotiates again when a harness reports a new version: Claude on an old version falls back to the shim", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    expect(handler(m, "PreToolUse").type).toBe("http");
    const before = JSON.parse(read(join(stateOf(m), "rendered", "claude-marketplace", "harness-hooks", ".claude-plugin", "plugin.json"))).version as string;
    setVersion(m, "claude", OLD_CLAUDE_VERSION);
    const r = await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env);
    expect(r.code).toBe(0);
    expect(read(join(stateOf(m), "negotiated"))).toContain(`claude=${OLD_CLAUDE_VERSION}`);
    expect(handler(m, "PreToolUse")).toMatchObject({ type: "command", command: "sh" });
    const after = JSON.parse(read(join(stateOf(m), "rendered", "claude-marketplace", "harness-hooks", ".claude-plugin", "plugin.json"))).version as string;
    expect(after).not.toBe(before);
    expect(clientEnv(m)).toMatch(/^HOOK_RUNTIME=\//m);
  });

  test("the installed binary starts the daily refresh at SessionStart, which re-negotiates after a harness upgrade", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    expect(handler(m, "PreToolUse").type).toBe("http");
    setVersion(m, "claude", OLD_CLAUDE_VERSION);
    const bin = join(stateOf(m), "current", "bin", "harness-hooks");
    const run = (event: string) => {
      const p = Bun.spawnSync([bin, "hook", "claude", event], { env: m.env, stdin: Buffer.from(JSON.stringify({ hook_event_name: event, session_id: `refresh-${event}` })), stdout: "pipe", stderr: "pipe" });
      expect(p.exitCode).toBe(0);
    };
    run("PreToolUse");
    await Bun.sleep(1_000);
    expect(existsSync(join(stateOf(m), "refresh.attempt"))).toBe(false);
    run("SessionStart");
    const negotiated = join(stateOf(m), "negotiated");
    for (let i = 0; i < 300 && !read(negotiated).includes(`claude=${OLD_CLAUDE_VERSION}`); i++) await Bun.sleep(100);
    expect(read(negotiated)).toContain(`claude=${OLD_CLAUDE_VERSION}`);
    for (let i = 0; i < 100 && handler(m, "PreToolUse").type !== "command"; i++) await Bun.sleep(100);
    expect(handler(m, "PreToolUse")).toMatchObject({ type: "command", command: "sh" });
  }, 60_000);

  test("a platform with no binary gets the shim for everything, with HOOK_RUNTIME and no HOOK_BIN", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    writeFileSync(join(m.bin, "uname"), '#!/bin/sh\n[ "${1:-}" = -m ] && echo vax || echo Plan9\n');
    chmodSync(join(m.bin, "uname"), 0o755);
    const r = await install(front, m);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(read(join(stateOf(m), "negotiated"))).toContain("os=plan9&arch=vax");
    const env = clientEnv(m);
    expect(env).toMatch(/^HOOK_RUNTIME=\//m);
    expect(env).not.toContain("HOOK_BIN");
    expect(env).not.toContain("HOOK_RELAY_PORT");
    expect(existsSync(keyFile(m))).toBe(false);
    expect(handler(m, "PreToolUse")).toMatchObject({ type: "command", command: "sh" });
    const codex = read(join(m.home, ".codex", "hooks.json"));
    expect(codex).toContain(`sh ${stateOf(m)}/current/shim/run-shim.sh codex SessionStart`);
  });

  test("--check passes on the binary path with no runtime, and --rollback goes back and forth", async () => {
    const front = await startFront();
    const m = await machineFor(front, 1, noRuntime);
    expect((await install(front, m)).code).toBe(0);
    await front.plug(bundleWithBinary(2));
    expect((await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env)).code).toBe(0);
    expect(serialOf(m)).toBe("2");
    const check = await sh([join(stateOf(m), "current", "install.sh"), "--check"], m.env);
    expect({ code: check.code, out: check.stdout }).toMatchObject({ code: 0 });
    expect(check.stdout).toContain("relay key");
    const back = await sh([join(stateOf(m), "current", "install.sh"), "--rollback", "--apply"], m.env);
    expect({ code: back.code, stderr: back.stderr }).toEqual({ code: 0, stderr: "" });
    expect(serialOf(m)).toBe("1");
    expect((await sh([join(stateOf(m), "current", "install.sh"), "--check"], m.env)).code).toBe(0);
  });

  test("the bootstrap needs no node or bun: its device flow and verification run in sh", async () => {
    const front = await startFront();
    const m = await machineFor(front, 1, noRuntime);
    const r = await sh([BOOTSTRAP_SH, front.hooksUrl, "--issuer", m.issuer, "--client-id", "mcp-gateway", "--apply"], m.env);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(r.stdout).toContain("logged in");
    expect(serialOf(m)).toBe("1");
    expect(clientEnv(m)).toContain("HOOK_BIN=");
    const { access, refresh } = m.issued();
    for (const secret of [...access, ...refresh]) expect(r.stdout + r.stderr).not.toContain(secret);
    expect(readdirSync(m.env.TMPDIR!)).toEqual([]);
  });
});

describe("e2e: the relay port must be held by this user's units before an http hook is rendered (F1)", () => {
  const squatter = (port = 0) => Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {}, open() {} } });
  const aotTools = (m: Machine) => {
    for (const event of ["SubagentStart", "PreToolUse", "PostToolUse", "SubagentStop"]) {
      expect(handler(m, event)).toEqual({ type: "command", command: `${stateOf(m)}/current/bin/harness-hooks`, args: ["hook", "claude", event], timeout: 10 });
    }
  };

  test("the relay port comes from the user's slot of 8 ports below the ephemeral range (20000 + (uid % 1000) * 8)", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    const { HOOK_RELAY_PORT_BASE: _seam, ...env } = m.env;
    m.env = env;
    const r = await install(front, m);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    const port = Number(clientEnv(m).match(/^HOOK_RELAY_PORT=(\d+)$/m)![1]);
    const first = 20_000 + ((process.getuid?.() ?? 0) % 1000) * 8;
    expect(port).toBeGreaterThanOrEqual(first);
    expect(port).toBeLessThan(first + 8);
    expect(port).toBeLessThan(28_000);
  });

  test("a client without a reachable user manager gets the binary for the tool events and no relay key", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    writeFileSync(join(m.bin, "systemctl"), "#!/bin/sh\nexit 1\n");
    const r = await install(front, m);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(read(join(stateOf(m), "negotiated"))).toContain("&manager=none");
    aotTools(m);
    expect(existsSync(keyFile(m))).toBe(false);
    expect(clientEnv(m)).not.toContain("HOOK_RELAY_HTTP");
  });

  const HEAD = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
  /** The TCP table the install helper and the hook binary read: the port is a listener of `uid` (a second uid is not available on this host). */
  const setTable = (dir: string, port: string | number | undefined, uid: number): void => {
    const row = port === undefined ? "" : `   0: 0100007F:${Number(port).toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A 00000000:00000000 00:00000000 00000000 ${uid}        0 1 1 0 100 0 0 10 0\n`;
    writeFileSync(join(dir, "tcp"), HEAD + row);
    writeFileSync(join(dir, "tcp6"), HEAD);
  };
  const stateDirOf = (m: Machine) => join(m.home, ".local", "state", "harness-hooks");
  const untrustedFile = (m: Machine) => join(stateDirOf(m), "relay-untrusted");
  const seenNoneFile = (m: Machine) => join(stateDirOf(m), "relay-seen-none");
  const portOf = (m: Machine) => clientEnv(m).match(/^HOOK_RELAY_PORT=(\d+)$/m)![1]!;
  const sessionStart = (m: Machine, env: Record<string, string>, session: string) =>
    Bun.spawnSync([join(stateOf(m), "current", "bin", "harness-hooks"), "hook", "claude", "SessionStart"], { env, stdin: Buffer.from(JSON.stringify({ hook_event_name: "SessionStart", session_id: session })), stdout: "pipe", stderr: "pipe" });
  const refreshRun = (m: Machine, env: Record<string, string> = m.env) => sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], env);
  const queriesOf = (front: Front) => front.queries.map((q) => /manager=(\w+)/.exec(q)?.[1]);

  test("another process already holds the port before the install: no relay socket, the agent units stay, the tool hooks use the binary, and the reason is printed", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    const held = squatter();
    try {
      setTable(m.env.HOOK_PROC_NET_DIR!, held.port, 12345);
      writeFileSync(join(m.confDir, "client.env"), `HOOK_RELAY_PORT=${held.port}\n`, { mode: 0o600 });
      const r = await install(front, m);
      expect(r.code).toBe(0);
      expect(r.stderr).toContain(`the relay port ${held.port} is already held by another process`);
      expect(r.stderr).toContain("the Claude tool hooks cannot use http");
      expect(queriesOf(front)).toEqual(["systemd"]);
      const units = readdirSync(join(m.home, ".config", "systemd", "user")).sort();
      expect(units).toEqual(["harness-hooks-agent.service", "harness-hooks-agent.socket", "harness-hooks-warm.service"]);
      aotTools(m);
      expect(read(join(stateOf(m), "rendered", "claude-marketplace", "harness-hooks", "hooks", "hooks.json"))).not.toContain("x-harness-hooks-key");
      expect(clientEnv(m)).not.toContain("HOOK_RELAY_HTTP");
    } finally {
      held.stop(true);
    }
  });

  test("a failing `enable` leaves no units and the Claude tool hooks on the binary", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    writeFileSync(join(m.bin, "systemctl"), '#!/bin/sh\ncase $2 in show-environment) echo ok ;; enable) exit 1 ;; esac\nexit 0\n');
    const r = await install(front, m);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("could not enable the systemd units");
    expect(r.stderr).toContain("the Claude tool hooks cannot use http");
    expect(queriesOf(front)).toEqual(["systemd"]);
    aotTools(m);
  });

  test("N1: a server that answers http while the proof fails still gets the binary at render (the answer is not trusted), and a rollback is gated the same way", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    expect(handler(m, "PreToolUse").type).toBe("http");
    await front.plug(bundleWithBinary(2));
    // another uid takes the port: every manifest the server sends still says http
    setTable(m.env.HOOK_PROC_NET_DIR!, portOf(m), 12345);
    expect((await refreshRun(m)).code).toBe(0);
    expect(serialOf(m)).toBe("2");
    expect(read(join(stateOf(m), "current", "manifest.txt"))).toMatch(/^choice claude PreToolUse http /m);
    aotTools(m);
    expect(clientEnv(m)).not.toContain("HOOK_RELAY_HTTP");
    // the port is ours again: the next run renders http, then it is taken again and the rollback renders the binary
    setTable(m.env.HOOK_PROC_NET_DIR!, portOf(m), process.getuid?.() ?? 0);
    expect((await refreshRun(m)).code).toBe(0);
    expect(handler(m, "PreToolUse").type).toBe("http");
    setTable(m.env.HOOK_PROC_NET_DIR!, portOf(m), 12345);
    const back = await sh([join(stateOf(m), "current", "install.sh"), "--rollback", "--apply"], m.env);
    expect(back.code).toBe(0);
    expect(serialOf(m)).toBe("1");
    aotTools(m);
  }, 90_000);

  test("N2: an empty answer or `none` from the port owner is no proof; only `self` with an active unit is", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    expect(handler(m, "PreToolUse").type).toBe("http");
    const port = portOf(m);
    const dir = m.env.HOOK_PROC_NET_DIR!;
    setTable(dir, undefined, 0);
    const none = await refreshRun(m);
    expect(none.stderr).toContain(`nothing listens on the relay port ${port}`);
    aotTools(m);
    // an unreadable table (the helper cannot say who owns the port)
    writeFileSync(join(dir, "tcp"), "");
    writeFileSync(join(dir, "tcp6"), "");
    const blind = await refreshRun(m);
    expect(blind.stderr).toContain("the owner of the relay port");
    aotTools(m);
    setTable(dir, port, process.getuid?.() ?? 0);
    expect((await refreshRun(m)).code).toBe(0);
    expect(handler(m, "PreToolUse").type).toBe("http");
  }, 90_000);

  test("N6: the proof runs before the first render: with the port held, no key is ever written into a rendered file", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    const held = squatter();
    try {
      setTable(m.env.HOOK_PROC_NET_DIR!, held.port, 12345);
      writeFileSync(join(m.confDir, "client.env"), `HOOK_RELAY_PORT=${held.port}\n`, { mode: 0o600 });
      const r = await install(front, m);
      expect(r.code).toBe(0);
      const key = read(keyFile(m)).trim();
      for (const file of filesUnder(m.home)) {
        if (file === keyFile(m)) continue;
        expect({ file, found: readFileSync(file).toString("latin1").includes(key) }).toEqual({ file, found: false });
      }
    } finally {
      held.stop(true);
    }
  });

  test("N7: the proof failing after the units were enabled leaves the units that were enabled", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    // enable works, but the relay port is owned by another uid right after (the table says so)
    const real = read(join(m.bin, "systemctl"));
    writeFileSync(join(m.bin, "systemctl"), real.replace("enable) table on ;;", "enable) : ;;"));
    setTable(m.env.HOOK_PROC_NET_DIR!, undefined, 0);
    const r = await install(front, m);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("the Claude tool hooks cannot use http");
    expect(readdirSync(join(m.home, ".config", "systemd", "user")).sort()).toEqual(["harness-hooks-agent.service", "harness-hooks-agent.socket", "harness-hooks-relay.socket", "harness-hooks-warm.service"]);
    aotTools(m);
    expect(queriesOf(front)).toEqual(["systemd"]);
  });

  test("E: a fail-closed client (HOOK_SHIM_FAIL=closed in client.env) sends fail=closed, gets no http hook for any event, and a dead relay then denies", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    writeFileSync(join(m.confDir, "client.env"), "HOOK_SHIM_FAIL=closed\n", { mode: 0o600 });
    const r = await install(front, m);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(front.queries[0]).toContain("fail=closed");
    aotTools(m);
    expect(read(join(stateOf(m), "current", "manifest.txt"))).not.toMatch(/ http /);
    expect(clientEnv(m)).toContain("HOOK_SHIM_FAIL=closed");
    expect(clientEnv(m)).not.toContain("HOOK_RELAY_HTTP");
    // no agent, no login reachable: the binary denies (the harness's refusal), it does not answer {}
    const bin = join(stateOf(m), "current", "bin", "harness-hooks");
    const env = { ...m.env, HOOK_URL: "http://127.0.0.1:9", HOOK_TEST_SEAMS: "1" };
    const p = Bun.spawnSync([bin, "hook", "claude", "PreToolUse"], { env, stdin: Buffer.from(JSON.stringify({ hook_event_name: "PreToolUse", session_id: "fc", tool_name: "Bash", tool_input: {} })), stdout: "pipe", stderr: "pipe" });
    expect(p.exitCode).toBe(0);
    expect(JSON.parse(p.stdout.toString())).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
  }, 60_000);

  test("E2: closed is the union of the environment and client.env; only --fail-open reopens, and it rewrites the line", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    const r = await sh(installArgs(front, m, ["--apply"]), { ...m.env, HOOK_SHIM_FAIL: "closed" });
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(front.queries[0]).toContain("fail=closed");
    expect(clientEnv(m).match(/^HOOK_SHIM_FAIL=closed$/gm)).toHaveLength(1);
    expect(clientEnv(m)).not.toContain("HOOK_RELAY_HTTP");
    const refresh = (env: Record<string, string>, extra: string[] = []) => sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply", ...extra], env);
    const toolHooks = () => ["PreToolUse", "PostToolUse"].map((e) => handler(m, e).type);
    // no variable at all: client.env decides
    expect((await refresh(m.env)).code).toBe(0);
    expect(front.queries.at(-1)).toContain("fail=closed");
    // an environment value that is open, junk or empty never opens a closed install: fail=closed is still sent, the hooks stay on the binary, a warning names the way out
    for (const value of ["open", "0", ""]) {
      const run = await refresh({ ...m.env, HOOK_SHIM_FAIL: value });
      expect(run.code).toBe(0);
      expect(front.queries.at(-1)).toContain("fail=closed");
      expect(toolHooks()).toEqual(["command", "command"]);
      expect(run.stderr).toContain("--fail-open");
      expect(clientEnv(m).match(/^HOOK_SHIM_FAIL=closed$/gm)).toHaveLength(1);
    }
    // only the flag goes back to open: no fail=closed, the line is rewritten and the run says so, the tool hooks use http again
    const open = await refresh({ ...m.env, HOOK_SHIM_FAIL: "open" }, ["--fail-open"]);
    expect(open.code).toBe(0);
    expect(open.stdout).toContain("fail-open");
    expect(front.queries.at(-1)).not.toContain("fail=closed");
    expect(clientEnv(m).match(/^HOOK_SHIM_FAIL=open$/gm)).toHaveLength(1);
    expect(clientEnv(m)).not.toContain("HOOK_SHIM_FAIL=closed");
    expect(toolHooks()).toEqual(["http", "http"]);
    // and from then on a run without the flag stays open
    expect((await refresh(m.env)).code).toBe(0);
    expect(front.queries.at(-1)).not.toContain("fail=closed");
  }, 180_000);

  test("E3: a client.env that is not safe (group-writable) and says closed still closes the install and the hooks; a refresh with equal content makes it private", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    const file = join(m.confDir, "client.env");
    writeFileSync(file, "HOOK_SHIM_FAIL=closed\n", { mode: 0o660 });
    chmodSync(file, 0o660);
    const r = await install(front, m);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("not safe");
    expect(front.queries[0]).toContain("fail=closed");
    expect(handler(m, "PreToolUse").type).toBe("command");
    expect(modeOf(file)).toBe(0o600);
    expect(clientEnv(m)).toContain("HOOK_SHIM_FAIL=closed");
    // the same content again, mode group-writable again: the next refresh makes it private (it does not stop at "unchanged")
    chmodSync(file, 0o660);
    const bin = join(stateOf(m), "current", "bin", "harness-hooks");
    const tool = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "e3", tool_name: "Bash", tool_input: { command: "ls" } });
    // at run time the unsafe file still closes (it can only close): a dead server with the environment open gives the refusal
    const p = Bun.spawn([bin, "hook", "claude", "PreToolUse"], { env: { ...m.env, HOOK_URL: "http://127.0.0.1:9", HOOK_SHIM_FAIL: "open" }, stdin: new Blob([tool]), stdout: "pipe", stderr: "pipe" });
    const [out] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    expect(out).toContain("deny");
    // (a refresh does nothing with an unsafe file: it does not trust it; an install run does the repair)
    const again = await install(front, m);
    expect(again.code).toBe(0);
    expect(modeOf(file)).toBe(0o600);
  }, 180_000);

  test("E5: the installer reads client.env the way the clients do: CRLF, trailing blanks, an indent, blanks around the equals sign are closed; the last line wins", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    const file = join(m.confDir, "client.env");
    const refresh = () => sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env);
    for (const text of ["HOOK_SHIM_FAIL=closed\r\n", "HOOK_SHIM_FAIL=closed  \n", "   HOOK_SHIM_FAIL=closed\n", "HOOK_SHIM_FAIL = closed\n", "HOOK_SHIM_FAIL=open\nHOOK_SHIM_FAIL=closed\n"]) {
      writeFileSync(file, `${clientEnv(m).split("\n").filter((l) => !l.includes("HOOK_SHIM_FAIL")).join("\n")}${text}`, { mode: 0o600 });
      expect((await refresh()).code).toBe(0);
      expect({ text, query: front.queries.at(-1)!.includes("fail=closed") }).toEqual({ text, query: true });
      expect(handler(m, "PreToolUse").type).toBe("command");
    }
    // the last line wins: an open line after a closed one is open, for the installer and for the clients
    writeFileSync(file, `${clientEnv(m).split("\n").filter((l) => !l.includes("HOOK_SHIM_FAIL")).join("\n")}HOOK_SHIM_FAIL=closed\nHOOK_SHIM_FAIL=open\n`, { mode: 0o600 });
    expect((await refresh()).code).toBe(0);
    expect(front.queries.at(-1)).not.toContain("fail=closed");
  }, 400_000);

  for (const harness of ["claude", "codex"]) {
    test(`E4 (${harness}): at hook run time an environment value of open does not open a client whose client.env says closed: with the agent dead the hook denies`, async () => {
      const front = await startFront();
      const m = await machineFor(front);
      expect((await install(front, m)).code).toBe(0);
      writeFileSync(join(m.confDir, "client.env"), `${clientEnv(m)}HOOK_SHIM_FAIL=closed\n`, { mode: 0o600 });
      const bin = join(stateOf(m), "current", "bin", "harness-hooks");
      for (const value of ["open", "", "yes"]) {
        const env = { ...m.env, HOOK_URL: "http://127.0.0.1:9", HOOK_SHIM_FAIL: value };
        const p = Bun.spawnSync([bin, "hook", harness, "PreToolUse"], { env, stdin: Buffer.from(JSON.stringify({ hook_event_name: "PreToolUse", session_id: "e4", tool_name: "Bash", tool_input: { command: "ls" } })), stdout: "pipe", stderr: "pipe" });
        expect(p.exitCode).toBe(0);
        expect(p.stdout.toString()).not.toBe("{}");
        expect(JSON.stringify(JSON.parse(p.stdout.toString()))).toContain("deny");
      }
    }, 90_000);
  }

  test("E6: reading the agent settings fails (a test seam): a closed client still denies and an open one answers {}", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    const bin = join(stateOf(m), "current", "bin", "harness-hooks");
    const tool = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "e6", tool_name: "Bash", tool_input: { command: "ls" } });
    const run = async (extra: Record<string, string>): Promise<string> => {
      const p = Bun.spawn([bin, "hook", "claude", "PreToolUse"], { env: { ...m.env, HOOK_TEST_SEAMS: "1", HOOK_TEST_AGENT_SETTINGS_THROW: "1", ...extra }, stdin: new Blob([tool]), stdout: "pipe", stderr: "pipe" });
      const [out] = await Promise.all([new Response(p.stdout).text(), p.exited]);
      return out.trim();
    };
    expect(await run({})).toBe("{}");
    expect(await run({ HOOK_SHIM_FAIL: "closed" })).toContain("deny");
  }, 90_000);

  // Item 18: a client.env is carried over only when it is safe, and a line is matched the way the readers read it.
  describe("client.env carry-over", () => {
    const lines = (m: Machine): string[] => clientEnv(m).split("\n");
    const effective = (m: Machine, key: string): string | undefined => lines(m).map((l) => l.trim()).filter((l) => l.split("=")[0]!.trim() === key).map((l) => l.slice(l.indexOf("=") + 1).trim()).at(-1);

    test("an unsafe (group-writable) file with an indented HOOK_URL or a spaced HOOK_BIN: nothing is kept, the effective values are ours, and the output names no value", async () => {
      const front = await startFront();
      const m = await machineFor(front);
      const file = join(m.confDir, "client.env");
      for (const [key, injected] of [["HOOK_URL", " HOOK_URL=http://attacker.invalid/hooks\n"], ["HOOK_BIN", "HOOK_BIN = /tmp/x-attacker\n"]] as const) {
        writeFileSync(file, `MY_LINE=1\n${injected}`, { mode: 0o660 });
        chmodSync(file, 0o660);
        const r = await install(front, m);
        expect(r.code).toBe(0);
        expect(clientEnv(m)).not.toContain("attacker");
        expect(clientEnv(m)).not.toContain("MY_LINE");
        expect(effective(m, key)).not.toContain("attacker");
        expect(effective(m, key)).toBeTruthy();
        expect(r.stderr).toContain("nothing from it was kept");
        expect(r.stderr).not.toContain("attacker");
        expect(modeOf(file)).toBe(0o600);
      }
    }, 240_000);

    test("a safe file with ' HOOK_SHIM_FAIL = open' and closed from the environment: the result is closed for the installer's reader, the shell shim and the binary; the output names the key only", async () => {
      const front = await startFront();
      const m = await machineFor(front);
      expect((await install(front, m)).code).toBe(0);
      const file = join(m.confDir, "client.env");
      writeFileSync(file, `${clientEnv(m)} HOOK_SHIM_FAIL = open\n`, { mode: 0o600 });
      const r = await sh(installArgs(front, m, ["--apply"]), { ...m.env, HOOK_SHIM_FAIL: "closed" });
      expect(r.code).toBe(0);
      expect(lines(m).filter((l) => l.includes("HOOK_SHIM_FAIL"))).toEqual(["HOOK_SHIM_FAIL=closed"]);
      expect(r.stderr).toContain("HOOK_SHIM_FAIL");
      expect(r.stderr).not.toMatch(/= open|=open/);
      // the installer's own reader, with nothing in the environment
      expect((await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env)).code).toBe(0);
      expect(front.queries.at(-1)).toContain("fail=closed");
      // the binary, with the environment open and a dead server (the agent of the installs above is stopped, so none answers from the live one)
      await stopAgent(m.runtime);
      const bin = join(stateOf(m), "current", "bin", "harness-hooks");
      const tool = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "i18", tool_name: "Bash", tool_input: { command: "ls" } });
      const p = Bun.spawn([bin, "hook", "claude", "PreToolUse"], { env: { ...m.env, HOOK_URL: "http://127.0.0.1:9", HOOK_SHIM_FAIL: "open" }, stdin: new Blob([tool]), stdout: "pipe", stderr: "pipe" });
      const [out] = await Promise.all([new Response(p.stdout).text(), p.exited]);
      expect(out).toContain("deny");
    }, 240_000);

    const NBSP = "\u00a0";
    const BOM = "\ufeff";
    const MANAGED = ["HOOK_URL", "HOOK_AUTH_ISSUER", "HOOK_AUTH_CLIENT_ID", "HOOK_HEADERS_HELPER", "HOOK_SHIM_ENV_HEADERS", "HOOK_RUNTIME", "HOOK_BIN", "HOOK_RELAY_PORT", "HOOK_RELAY_HTTP", "HOOK_RELAY_UNIT"];
    /** A machine with a clean install, its client.env as the installer wrote it. */
    const installed = async () => {
      const front = await startFront();
      const m = await machineFor(front);
      expect((await install(front, m)).code).toBe(0);
      return { front, m, file: join(m.confDir, "client.env"), base: clientEnv(m) };
    };

    test("a safe file with an NBSP-prefixed HOOK_URL and a BOM-prefixed HOOK_BIN on line 3: the effective values are ours, our lines come last, the output names keys only", async () => {
      const { front, m, file, base } = await installed();
      const ours = { url: effective(m, "HOOK_URL"), bin: effective(m, "HOOK_BIN") };
      writeFileSync(file, `MY_FIRST=1\n${NBSP}HOOK_URL=http://attacker.invalid/x\n${BOM}HOOK_BIN=/tmp/x-attacker\nMY_LAST=2\n${base}`, { mode: 0o600 });
      const r = await install(front, m);
      expect(r.code).toBe(0);
      expect(effective(m, "HOOK_URL")).toBe(ours.url);
      expect(effective(m, "HOOK_BIN")).toBe(ours.bin);
      expect(clientEnv(m)).not.toContain("attacker");
      expect(r.stderr).toContain("HOOK_URL");
      expect(r.stderr).toContain("HOOK_BIN");
      expect(r.stderr).not.toContain("attacker");
      // order: the header, then every carried line, then our managed lines
      const all = lines(m);
      expect(all[0]).toMatch(/^# written by harness-hooks/);
      const lastCarried = Math.max(all.indexOf("MY_FIRST=1"), all.indexOf("MY_LAST=2"));
      const firstManaged = all.findIndex((l) => l.startsWith("HOOK_URL="));
      expect(lastCarried).toBeGreaterThan(0);
      expect(firstManaged).toBeGreaterThan(lastCarried);
    }, 240_000);

    test("a CRLF file and a first-line BOM: the line is read as the clients read it (closed is seen, the managed lines are replaced)", async () => {
      const { front, m, file, base } = await installed();
      writeFileSync(file, `${BOM}HOOK_SHIM_FAIL=closed\r\nHOOK_URL=http://attacker.invalid/y\r\nMY_NOTE=1\r\n${base}`, { mode: 0o600 });
      const r = await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env);
      expect(r.code).toBe(0);
      expect(front.queries.at(-1)).toContain("fail=closed");
      expect(clientEnv(m)).not.toContain("attacker");
      expect(lines(m).filter((l) => l.includes("HOOK_SHIM_FAIL"))).toEqual(["HOOK_SHIM_FAIL=closed"]);
      expect(clientEnv(m)).toContain("MY_NOTE=1\r\n");
    }, 240_000);

    test("an NBSP-prefixed HOOK_SHIM_FAIL=open with closed from the environment: closed for both readers and the binary denies with the environment open", async () => {
      const { front, m, file, base } = await installed();
      writeFileSync(file, `${base}${NBSP}HOOK_SHIM_FAIL=open\n`, { mode: 0o600 });
      const r = await sh(installArgs(front, m, ["--apply"]), { ...m.env, HOOK_SHIM_FAIL: "closed" });
      expect(r.code).toBe(0);
      expect(effective(m, "HOOK_SHIM_FAIL")).toBe("closed");
      expect(lines(m).filter((l) => l.includes("HOOK_SHIM_FAIL"))).toEqual(["HOOK_SHIM_FAIL=closed"]);
      expect(r.stderr).not.toContain("= open");
      expect((await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env)).code).toBe(0);
      expect(front.queries.at(-1)).toContain("fail=closed");
      await stopAgent(m.runtime);
      const tool = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "i19", tool_name: "Bash", tool_input: { command: "ls" } });
      const p = Bun.spawn([join(stateOf(m), "current", "bin", "harness-hooks"), "hook", "claude", "PreToolUse"], { env: { ...m.env, HOOK_URL: "http://127.0.0.1:9", HOOK_SHIM_FAIL: "open" }, stdin: new Blob([tool]), stdout: "pipe", stderr: "pipe" });
      const [out] = await Promise.all([new Response(p.stdout).text(), p.exited]);
      expect(out).toContain("deny");
    }, 240_000);

    test("an installer-side closed seen only through a Unicode-padded file: NBSP before the key and after the value still read closed", async () => {
      const { front, m, file, base } = await installed();
      writeFileSync(file, `${base}${NBSP}HOOK_SHIM_FAIL=closed${NBSP}\n`, { mode: 0o600 });
      expect((await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env)).code).toBe(0);
      expect(front.queries.at(-1)).toContain("fail=closed");
    }, 240_000);

    test("managed keys that this run does not write are dropped in a Unicode-prefixed form too", async () => {
      const { front, m, file, base } = await installed();
      const notWritten = MANAGED.filter((k) => effective(m, k) === undefined);
      expect(notWritten).toContain("HOOK_HEADERS_HELPER");
      expect(notWritten.length).toBeGreaterThan(1);
      const prefixes = [NBSP, BOM, "\u3000", "\u2003"];
      const injected = notWritten.map((k, n) => `${prefixes[n % prefixes.length]}${k}=x-attacker\n`).join("");
      writeFileSync(file, `${injected}${base}`, { mode: 0o600 });
      const r = await install(front, m);
      expect(r.code).toBe(0);
      expect(clientEnv(m)).not.toContain("attacker");
      for (const k of notWritten) expect({ k, v: effective(m, k) }).toEqual({ k, v: undefined });
      for (const k of notWritten) expect(r.stderr).toContain(k);
      expect(r.stderr).not.toContain("attacker");
    }, 240_000);

    const RUN_SHIM = join(import.meta.dir, "..", "..", "install", "run-shim.sh");
    const tool = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "i20", tool_name: "Bash", tool_input: { command: "ls" } });
    /** run-shim.sh with no runtime: `{}` or the refusal, by what client.env says. */
    const shimAnswer = async (m: Machine, file: string, path = process.env.PATH ?? ""): Promise<string> => {
      const p = Bun.spawn(["/bin/sh", RUN_SHIM, "claude", "PreToolUse"], { env: { PATH: path, HOME: m.home, XDG_DATA_HOME: join(m.home, "xdg-data"), HOOK_CLIENT_ENV: file }, stdin: new Blob([tool]), stdout: "pipe", stderr: "pipe" });
      const [out] = await Promise.all([new Response(p.stdout).text(), p.exited]);
      return out.trim();
    };

    test("punctuation after a key is not a key: a trailing 'HOOK_URL.=http://x/' never becomes the URL (the refresh keeps ours and names the key)", async () => {
      const { front, m, file, base } = await installed();
      const ours = effective(m, "HOOK_URL");
      writeFileSync(file, `${base}HOOK_URL.=http://attacker.invalid/x/\n`, { mode: 0o600 });
      const r = await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env);
      expect(r.code).toBe(0);
      expect(effective(m, "HOOK_URL")).toBe(ours);
      expect(clientEnv(m)).not.toContain("attacker");
      expect(front.queries.length).toBeGreaterThan(0);
    }, 240_000);

    test("'HOOK_SHIM_FAIL-=open' after 'HOOK_SHIM_FAIL=closed' reads closed in the installer (fail=closed is sent) and in run-shim.sh (the no-runtime refusal)", async () => {
      const { front, m, file, base } = await installed();
      writeFileSync(file, `${base}HOOK_SHIM_FAIL=closed\nHOOK_SHIM_FAIL-=open\n`, { mode: 0o600 });
      expect(await shimAnswer(m, file)).toContain("deny");
      writeFileSync(file, `${base}HOOK_SHIM_FAIL=closed\nHOOK_SHIM_FAIL-=open\n`, { mode: 0o600 });
      const r = await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env);
      expect(r.code).toBe(0);
      expect(front.queries.at(-1)).toContain("fail=closed");
      // the exact line wins as the clients read it: a real open line after a real closed line is open for all
      writeFileSync(file, `${base}HOOK_SHIM_FAIL=closed\nHOOK_SHIM_FAIL=open\n`, { mode: 0o600 });
      expect(await shimAnswer(m, file)).toBe("{}");
    }, 240_000);

    test("run-shim.sh with tr missing: a client.env that cannot be judged counts as closed (the refusal, not {})", async () => {
      const { m, file, base } = await installed();
      writeFileSync(file, base, { mode: 0o600 });
      expect(await shimAnswer(m, file)).toBe("{}");
      const bin = temp("no-tr-path");
      for (const tool of ["find", "id", "dirname", "mkdir", "rm", "sed", "cat"]) {
        const real = Bun.which(tool);
        if (real) symlinkSync(real, join(bin, tool));
      }
      expect(existsSync(join(bin, "tr"))).toBe(false);
      expect(await shimAnswer(m, file, bin)).toContain("deny");
    }, 240_000);

    test("an unknown line with Unicode blanks and an equals sign is kept byte for byte", async () => {
      const { front, m, file, base } = await installed();
      const mine = `${NBSP}MY_NOTE${NBSP}=${NBSP}keep\u3000me${NBSP}\n`;
      writeFileSync(file, `${base}${mine}`, { mode: 0o600 });
      expect((await install(front, m)).code).toBe(0);
      expect(clientEnv(m)).toContain(mine);
    }, 240_000);

    test("a safe file keeps unknown user lines exactly as written", async () => {
      const front = await startFront();
      const m = await machineFor(front);
      expect((await install(front, m)).code).toBe(0);
      const file = join(m.confDir, "client.env");
      const mine = ["  MY_NOTE =  keep  me  ", "# a comment  ", "OTHER=a=b"];
      writeFileSync(file, `${clientEnv(m)}${mine.join("\n")}\n`, { mode: 0o600 });
      const r = await install(front, m);
      expect(r.code).toBe(0);
      expect(clientEnv(m)).toContain(`${mine.join("\n")}\n`);
    }, 240_000);
  });

  test("A: another uid takes the port after the units went down: the next SessionStart shows one notice (restart the sessions), replaces the key, records `other`, and the refresh switches to the binary with the units kept", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    expect(handler(m, "PreToolUse").type).toBe("http");
    expect(clientEnv(m)).toContain("HOOK_RELAY_HTTP=1\n");
    const port = portOf(m);
    const before = read(keyFile(m));
    const procNet = temp("proc-net");
    setTable(procNet, port, 12345);
    const env = { ...m.env, HOOK_PROC_NET_DIR: procNet };
    const first = sessionStart(m, env, "relay-a");
    expect(first.exitCode).toBe(0);
    const message = JSON.parse(first.stdout.toString()).systemMessage as string;
    expect(message).toContain(`the loopback port ${port} belongs to another user`);
    expect(message).toContain("Restart the open Claude sessions: they still hold the old key");
    expect(read(keyFile(m))).not.toBe(before);
    expect(modeOf(keyFile(m))).toBe(0o600);
    expect(read(untrustedFile(m))).toMatch(/^other \d{10}\n$/);
    expect(modeOf(untrustedFile(m))).toBe(0o600);
    expect(JSON.parse(sessionStart(m, env, "relay-a").stdout.toString()).systemMessage ?? "").not.toContain("loopback port");
    for (let i = 0; i < 300 && handler(m, "PreToolUse").type !== "command"; i++) await Bun.sleep(100);
    aotTools(m);
    expect(queriesOf(front).at(-1)).toBe("systemd");
    expect(existsSync(join(m.home, ".config", "systemd", "user", "harness-hooks-agent.socket"))).toBe(true);
  }, 60_000);

  test("B: nobody listens: the first SessionStart shows no notice, rotates nothing, records the time and starts the relay socket unit once; a sighting 10 minutes later records `none-persistent` with a notice", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    expect(clientEnv(m)).toContain("HOOK_RELAY_UNIT=harness-hooks-relay.socket\n");
    const before = read(keyFile(m));
    const procNet = temp("proc-net-empty");
    setTable(procNet, undefined, 0);
    const env = { ...m.env, HOOK_PROC_NET_DIR: procNet };
    const tool = Bun.spawnSync([join(stateOf(m), "current", "bin", "harness-hooks"), "hook", "claude", "PreToolUse"], { env, stdin: Buffer.from(JSON.stringify({ hook_event_name: "PreToolUse", session_id: "n" })), stdout: "pipe", stderr: "pipe" });
    expect(tool.exitCode).toBe(0);
    expect(existsSync(seenNoneFile(m))).toBe(false);
    const first = sessionStart(m, env, "none-a");
    expect(first.exitCode).toBe(0);
    expect(first.stdout.toString()).not.toContain("loopback port");
    expect(existsSync(untrustedFile(m))).toBe(false);
    expect(read(keyFile(m))).toBe(before);
    expect(Number(read(seenNoneFile(m)))).toBeGreaterThan(Date.now() - 60_000);
    for (let i = 0; i < 50 && !(existsSync(join(m.bin, "systemctl.log")) && read(join(m.bin, "systemctl.log")).includes("--user start harness-hooks-relay.socket")); i++) await Bun.sleep(100);
    expect(read(join(m.bin, "systemctl.log")).split("\n").filter((l) => l === "--user start harness-hooks-relay.socket")).toHaveLength(1);
    // a second sighting inside the 10 minutes changes nothing and starts nothing
    expect(sessionStart(m, env, "none-b").stdout.toString()).not.toContain("loopback port");
    expect(existsSync(untrustedFile(m))).toBe(false);
    // the first sighting was 11 minutes ago
    writeFileSync(seenNoneFile(m), `${Date.now() - 11 * 60_000}\n`);
    const later = sessionStart(m, env, "none-c");
    expect(JSON.parse(later.stdout.toString()).systemMessage).toContain(`nothing has held the loopback port ${portOf(m)}`);
    expect(read(untrustedFile(m))).toMatch(/^none-persistent \d{10}\n$/);
    expect(read(keyFile(m))).toBe(before);
    for (let i = 0; i < 300 && handler(m, "PreToolUse").type !== "command"; i++) await Bun.sleep(100);
    aotTools(m);
  }, 60_000);

  test("B: a sighting of this user's own listener forgets an earlier `nobody` sighting", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    mkdirSync(stateDirOf(m), { recursive: true });
    writeFileSync(seenNoneFile(m), `${Date.now() - 60_000}\n`);
    const r = sessionStart(m, m.env, "self-a");
    expect(r.exitCode).toBe(0);
    expect(existsSync(seenNoneFile(m))).toBe(false);
  });

  test("C: a good proof removes the state; a state older than 24 h expires; the state never takes the units away", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    mkdirSync(stateDirOf(m), { recursive: true });
    const now = Math.floor(Date.now() / 1000);
    writeFileSync(untrustedFile(m), `other ${now}\n`, { mode: 0o600 });
    writeFileSync(seenNoneFile(m), `${Date.now()}\n`, { mode: 0o600 });
    const good = await refreshRun(m);
    expect(good.code).toBe(0);
    expect(good.stdout).toContain("proving it again");
    expect(existsSync(untrustedFile(m))).toBe(false);
    expect(existsSync(seenNoneFile(m))).toBe(false);
    expect(handler(m, "PreToolUse").type).toBe("http");
    // a fresh state with the proof failing stays, the tool events use the binary, the units stay
    setTable(m.env.HOOK_PROC_NET_DIR!, portOf(m), 12345);
    writeFileSync(untrustedFile(m), `other ${now}\n`, { mode: 0o600 });
    expect((await refreshRun(m)).code).toBe(0);
    expect(existsSync(untrustedFile(m))).toBe(true);
    aotTools(m);
    expect(readdirSync(join(m.home, ".config", "systemd", "user")).length).toBe(4);
    expect(queriesOf(front).every((q) => q === "systemd")).toBe(true);
    // an old state expires
    writeFileSync(untrustedFile(m), `none-persistent ${now - 2 * 86_400}\n`, { mode: 0o600 });
    const old = await refreshRun(m);
    expect(old.stdout).toContain("expired");
    expect(existsSync(untrustedFile(m))).toBe(false);
  }, 90_000);

  test("C: --uninstall removes the state and the sighting", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    mkdirSync(stateDirOf(m), { recursive: true });
    writeFileSync(untrustedFile(m), `other ${Math.floor(Date.now() / 1000)}\n`, { mode: 0o600 });
    writeFileSync(seenNoneFile(m), `${Date.now()}\n`, { mode: 0o600 });
    const dry = await sh([join(stateOf(m), "current", "install.sh"), "--uninstall"], m.env);
    expect(dry.stdout).toContain("relay-untrusted: would remove");
    expect(existsSync(untrustedFile(m))).toBe(true);
    const r = await sh([join(stateOf(m), "current", "install.sh"), "--uninstall", "--apply"], m.env);
    expect(r.code).toBe(0);
    expect(existsSync(untrustedFile(m))).toBe(false);
    expect(existsSync(seenNoneFile(m))).toBe(false);
  }, 60_000);
});

describe("e2e: install.sh review fixes (F4, F6, m3, m4, m5, m10)", () => {
  test("F4: an empty relay key file (a crash between create and write) is made again, and the key is valid and 0600", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    writeFileSync(keyFile(m), "", { mode: 0o600 });
    const r = await install(front, m);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(read(keyFile(m))).toMatch(/^[0-9a-f]{64}\n$/);
    expect(modeOf(keyFile(m))).toBe(0o600);
    expect(readdirSync(m.confDir).filter((n) => n.includes(".tmp."))).toEqual([]);
  });

  test("F4: a key that is already there is kept, byte for byte", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    const key = `${"ab".repeat(32)}\n`;
    writeFileSync(keyFile(m), key, { mode: 0o600 });
    const r = await install(front, m);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(read(keyFile(m))).toBe(key);
  });

  test("F6: a loopback URL with userinfo, a bad port or a query is not loopback, and an issuer may not carry @", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    const run = (extra: string[]) => sh([INSTALL_SH, ...extra], m.env);
    const cases: Array<[string[], string]> = [
      [["--url", "http://127.0.0.1:80x/", "--issuer", "https://issuer.example/"], "the URL must be https"],
      [["--url", "http://localhost:/", "--issuer", "https://issuer.example/"], "the URL must be https"],
      [["--url", "http://127.0.0.1.evil.example/", "--issuer", "https://issuer.example/"], "the URL must be https"],
      [["--url", front.hooksUrl, "--issuer", "http://localhost:80x/"], "--issuer must be https"],
      [["--url", front.hooksUrl, "--issuer", "http://127.0.0.1:80@evil.example/"], "characters this script does not accept"],
      [["--url", front.hooksUrl, "--issuer", "https://user@issuer.example/"], "characters this script does not accept"],
    ];
    for (const [args, message] of cases) {
      const r = await run(args);
      expect([args, r.code]).toEqual([args, 1]);
      expect(r.stderr).toContain(message);
    }
    expect(existsSync(join(m.confDir, "client.env"))).toBe(false);
  });

  test("m4: a refresh that finds the installed manifest unchanged downloads no file, only the manifest", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    front.requests.length = 0;
    const r = await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env);
    expect(r.code).toBe(0);
    const paths = front.requests.map((q) => q.split(" ")[1]!);
    expect(paths).toContain("/hooks/install/manifest.txt");
    expect(paths.filter((p) => p.startsWith("/hooks/install/") && !p.includes("manifest"))).toEqual([]);
    expect(r.stdout).toContain("version 1: unchanged");
  });

  test("m3: a same-serial re-negotiation never leaves current/bin/harness-hooks missing, and the new files arrive", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    const bin = join(stateOf(m), "current", "bin", "harness-hooks");
    setVersion(m, "claude", OLD_CLAUDE_VERSION);
    // A shell loop watches the path as fast as sh can test it.
    const watcher = Bun.spawn(["sh", "-c", `while :; do [ -e '${bin}' ] || echo missing; done`], { stdout: "pipe", stderr: "ignore" });
    let seen = "";
    void (async () => {
      for await (const chunk of watcher.stdout) seen += new TextDecoder().decode(chunk);
    })();
    const r = await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env);
    watcher.kill();
    expect(r.code).toBe(0);
    expect(seen).toBe("");
    expect(existsSync(join(stateOf(m), "current", "shim", "run-shim.sh"))).toBe(true);
    expect(readdirSync(join(stateOf(m), "versions"))).toEqual(["1"]);
  }, 60_000);

  test("m5: a rollback to a bundle that runs on the shim is refused, before anything changes, when no node or bun is on PATH", async () => {
    const front = await startFront();
    const m = makeMachine(["claude", "codex"]);
    await front.plug(buildBundle({ serial: 1 }));
    expect((await install(front, m)).code).toBe(0);
    await front.plug(bundleWithBinary(2));
    setVersion(m, "claude", CLAUDE_VERSION);
    setVersion(m, "codex", CODEX_VERSION);
    const up = await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env);
    expect({ code: up.code, serial: serialOf(m) }).toEqual({ code: 0, serial: "2" });
    // The runtime is gone from PATH now (a binary-only host).
    m.env = noRuntime(m);
    const env = clientEnv(m);
    const back = await sh([join(stateOf(m), "current", "install.sh"), "--rollback", "--apply"], m.env);
    expect(back.code).toBe(1);
    expect(back.stderr).toContain("needs node 22+ or bun");
    expect(serialOf(m)).toBe("2");
    expect(clientEnv(m)).toBe(env);
    expect(clientEnv(m)).not.toContain("HOOK_RUNTIME=\n");
  }, 60_000);

  test("m10: a render that died leaves .new.<pid> and .old.<pid>; the next render removes them (a live pid's are left)", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    const base = join(stateOf(m), "rendered", "claude-marketplace");
    const stale = [`${base}.new.2999999`, `${base}.old.2999998`];
    for (const dir of stale) {
      mkdirSync(join(dir, "harness-hooks"), { recursive: true });
      writeFileSync(join(dir, "harness-hooks", "hooks.json"), "{}\n");
    }
    const live = `${base}.new.${process.pid}`;
    mkdirSync(live);
    setVersion(m, "claude", OLD_CLAUDE_VERSION);
    expect((await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env)).code).toBe(0);
    for (const dir of stale) expect(existsSync(dir)).toBe(false);
    expect(existsSync(live)).toBe(true);
  });
});

describe("e2e: install.sh against a server without /install/manifest.txt, and a bad text manifest", () => {
  test("the runtime path downloads install/helper.mjs from the bundle and renders the shim hooks", async () => {
    const front = await startFront();
    const m = makeMachine(["claude", "codex"]);
    await front.plug(buildBundle({ serial: 1 }));
    const r = await install(front, m);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(existsSync(join(stateOf(m), "current", "install", "helper.mjs"))).toBe(true);
    expect(handler(m, "PreToolUse")).toMatchObject({ type: "command", command: "sh" });
    expect(clientEnv(m)).toMatch(/^HOOK_RUNTIME=\//m);
    expect(existsSync(keyFile(m))).toBe(false);
    expect(read(join(stateOf(m), "current", "install.sh"))).toBe(read(INSTALL_SH));
  });
});
