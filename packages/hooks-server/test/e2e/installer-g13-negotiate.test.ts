import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_VERSION, CODEX_VERSION, OLD_CLAUDE_VERSION, PLATFORM, binary, bundleWithBinary, noRuntime, prepareBinary, setVersion, sha } from "./installer-binary-kit.ts";
import { BOOTSTRAP_SH, cleanupAll, filesUnder, serialOf, sh, startFront } from "./installer-kit.ts";
import { install, machineFor, stateOf, read, clientEnv, keyFile, claudeHooks, handler, modeOf } from "./installer-g13-kit.ts";

// G13 (contract C4, C6): install.sh negotiates with the server, installs the platform binary and renders the hook files per transport.
// The binary is the real one (contract C3), compiled here with the build's flags for this machine's platform.

afterAll(cleanupAll);
beforeAll(prepareBinary, 120_000);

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
