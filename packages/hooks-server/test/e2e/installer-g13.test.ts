import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { CLAUDE_VERSION, CODEX_VERSION, OLD_CLAUDE_VERSION, PLATFORM, binary, bundleWithBinary, noRuntime, prepareBinary, setVersion, sha } from "./installer-binary-kit.ts";
import { BOOTSTRAP_SH, INSTALL_SH, buildBundle, cleanupAll, filesUnder, install, makeMachine, serialOf, sh, startFront, temp, workingUserManager, type Front, type Machine } from "./installer-kit.ts";

// G13 (contract C4, C6): install.sh negotiates with the server, installs the platform binary and renders the hook files per transport.
// The binary is the real one (contract C3), compiled here with the build's flags for this machine's platform.

afterAll(cleanupAll);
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

  test("another process already holds the port before the install: the install falls to the binary, says why, and registers no http hook", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    const held = squatter();
    try {
      writeFileSync(join(m.confDir, "client.env"), `HOOK_RELAY_PORT=${held.port}\n`, { mode: 0o600 });
      const r = await install(front, m);
      expect(r.code).toBe(0);
      expect(r.stderr).toContain(`the relay port ${held.port} is already held by another process`);
      expect(r.stderr).toContain("the Claude tool hooks cannot use http");
      expect(front.queries.map((q) => /manager=(\w+)/.exec(q)?.[1])).toEqual(["systemd", "none"]);
      expect(read(join(stateOf(m), "negotiated"))).toContain("&manager=none");
      aotTools(m);
      expect(read(join(stateOf(m), "rendered", "claude-marketplace", "harness-hooks", "hooks", "hooks.json"))).not.toContain("x-harness-hooks-key");
      expect(clientEnv(m)).not.toContain("HOOK_RELAY_HTTP");
    } finally {
      held.stop(true);
    }
  });

  test("a failing `enable` also leaves the Claude tool hooks on the binary, and the re-negotiation sends manager=none", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    writeFileSync(join(m.bin, "systemctl"), '#!/bin/sh\ncase $2 in show-environment) echo ok ;; enable) exit 1 ;; esac\nexit 0\n');
    const r = await install(front, m);
    expect(r.code).toBe(0);
    expect(front.queries.map((q) => /manager=(\w+)/.exec(q)?.[1])).toEqual(["systemd", "none"]);
    aotTools(m);
  });

  test("a second process takes the port after the units went down: the next SessionStart shows one notice, replaces the key, records the state, and the refresh switches to the binary", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    expect(handler(m, "PreToolUse").type).toBe("http");
    expect(clientEnv(m)).toContain("HOOK_RELAY_HTTP=1\n");
    const port = clientEnv(m).match(/^HOOK_RELAY_PORT=(\d+)$/m)![1]!;
    const before = read(keyFile(m));
    // The port is taken by a listener of another uid: the table the check reads says so (a second uid is not available here).
    const procNet = temp("proc-net");
    const row = `   0: 0100007F:${Number(port).toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A 00000000:00000000 00:00000000 00000000 12345        0 1 1 0 100 0 0 10 0\n`;
    const head = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
    writeFileSync(join(procNet, "tcp"), head + row);
    writeFileSync(join(procNet, "tcp6"), head);
    const env = { ...m.env, HOOK_PROC_NET_DIR: procNet };
    const bin = join(stateOf(m), "current", "bin", "harness-hooks");
    const run = (session: string) => Bun.spawnSync([bin, "hook", "claude", "SessionStart"], { env, stdin: Buffer.from(JSON.stringify({ hook_event_name: "SessionStart", session_id: session })), stdout: "pipe", stderr: "pipe" });
    const first = run("relay-a");
    expect(first.exitCode).toBe(0);
    expect(JSON.parse(first.stdout.toString()).systemMessage).toContain(`the loopback port ${port} belongs to another user`);
    expect(read(keyFile(m))).not.toBe(before);
    expect(modeOf(keyFile(m))).toBe(0o600);
    const state = join(m.home, ".local", "state", "harness-hooks", "relay-untrusted");
    expect(read(state)).toMatch(/^listener_other_uid /);
    expect(JSON.parse(run("relay-a").stdout.toString()).systemMessage ?? "").not.toContain("loopback port");
    for (let i = 0; i < 300 && handler(m, "PreToolUse").type !== "command"; i++) await Bun.sleep(100);
    aotTools(m);
    expect(read(join(stateOf(m), "negotiated"))).toContain("&manager=none");
  }, 60_000);

  test("nobody listens on the port at SessionStart (the units are down): the same notice, and a tool-only session is untouched", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    const bin = join(stateOf(m), "current", "bin", "harness-hooks");
    // No socket unit holds the port (the on-demand agent of this machine would, so the table the check reads is an empty one).
    const procNet = temp("proc-net-empty");
    const head = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
    writeFileSync(join(procNet, "tcp"), head);
    writeFileSync(join(procNet, "tcp6"), head);
    const run = (event: string) => Bun.spawnSync([bin, "hook", "claude", event], { env: { ...m.env, HOOK_PROC_NET_DIR: procNet }, stdin: Buffer.from(JSON.stringify({ hook_event_name: event, session_id: `down-${event}` })), stdout: "pipe", stderr: "pipe" });
    const tool = run("PreToolUse");
    expect(tool.exitCode).toBe(0);
    expect(existsSync(join(m.home, ".local", "state", "harness-hooks", "relay-untrusted"))).toBe(false);
    const start = run("SessionStart");
    expect(JSON.parse(start.stdout.toString()).systemMessage).toContain("is not held by your harness-hooks socket unit");
    expect(read(join(m.home, ".local", "state", "harness-hooks", "relay-untrusted"))).toMatch(/^listener_missing /);
    for (let i = 0; i < 300 && handler(m, "PreToolUse").type !== "command"; i++) await Bun.sleep(100);
    aotTools(m);
  }, 60_000);

  test("while the state file exists, a refresh asks for manager=none and the tool events stay on the binary", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    mkdirSync(join(m.home, ".local", "state", "harness-hooks"), { recursive: true });
    writeFileSync(join(m.home, ".local", "state", "harness-hooks", "relay-untrusted"), "listener_missing 2026-12-19T00:00:00.000Z\n");
    const r = await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env);
    expect(r.code).toBe(0);
    expect(read(join(stateOf(m), "negotiated"))).toContain("&manager=none");
    aotTools(m);
  });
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
    expect((await install(front, m)).code).toBe(0);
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
