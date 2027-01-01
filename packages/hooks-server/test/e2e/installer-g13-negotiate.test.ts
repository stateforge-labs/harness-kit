import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { packageVersion } from "@stateforge-labs/harness-hooks";
import { CLAUDE_VERSION, CODEX_VERSION, OLD_CLAUDE_VERSION, PLATFORM, binary, bundleWithBinary, noRuntime, prepareBinary, setVersion, sha } from "./installer-binary-kit.ts";
import { BOOTSTRAP_SH, buildBundle, cleanupAll, filesUnder, makeMachine, serialOf, sh, startFront, useTestScope } from "./installer-kit.ts";
import { processTree, tcpListenersOf } from "./proc-kit.ts";
import { install, machineFor, stateOf, read, clientEnv, claudeHooks, handler, modeOf, aotTools } from "./installer-g13-kit.ts";
import { reapAfterAll } from "../reap-children.ts";

reapAfterAll();

// G13 (contract C4, C6): install.sh negotiates with the server, installs the platform binary and renders the hook files per transport.
// The binary is the real one (contract C3), compiled here with the build's flags for this machine's platform.

afterAll(cleanupAll);
useTestScope();
beforeAll(prepareBinary, 120_000);

describe("e2e: install.sh negotiates and installs the binary (G13 C4, C6)", () => {
  test("with no node or bun on PATH: the binary is installed, client.env has HOOK_BIN and no HOOK_RUNTIME", async () => {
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
    expect(env).not.toContain("HOOK_RUNTIME");
    expect(env).not.toContain("HOOK_RELAY");
    expect(read(join(stateOf(m), "negotiated"))).toContain(`os=${PLATFORM.split("-")[0]}&arch=${PLATFORM.split("-")[1]}&claude=${CLAUDE_VERSION}&codex=${CODEX_VERSION}`);
    expect(m.logged).toBe(true);
  }, 120_000);

  test("Claude hooks: the binary as a command for every event (ADR 0008), never the shim, never an http hook", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    aotTools(m);
    expect(handler(m, "SessionStart")).toEqual({ type: "command", command: `${stateOf(m)}/current/bin/harness-hooks`, args: ["hook", "claude", "SessionStart"], timeout: 10 });
    expect(claudeHooks(m).PreToolUse![0]!.matcher).toBe("Agent|Bash");
    // ADR 0008: the rendered file has only `command` hooks, one per event, and nothing of ours is an http hook.
    const rendered = claudeHooks(m);
    expect(Object.keys(rendered).sort()).toEqual(["PostToolUse", "PreToolUse", "SessionStart", "SubagentStart", "SubagentStop"]);
    for (const [event, groups] of Object.entries(rendered)) {
      const handlers = groups.flatMap((g) => g.hooks);
      expect({ event, types: handlers.map((h) => h.type) }).toEqual({ event, types: ["command"] });
      expect(handlers[0]!.command).toBe(`${stateOf(m)}/current/bin/harness-hooks`);
    }
    const plugin = JSON.parse(read(join(stateOf(m), "rendered", "claude-marketplace", "harness-hooks", ".claude-plugin", "plugin.json"))) as { version: string };
    const hooksText = read(join(stateOf(m), "rendered", "claude-marketplace", "harness-hooks", "hooks", "hooks.json"));
    expect(plugin.version).toBe(`${packageVersion()}-${sha(hooksText).slice(0, 12)}`);
    const dir = join(stateOf(m), "rendered", "claude-marketplace");
    expect(modeOf(dir)).toBe(0o700);
    for (const file of filesUnder(dir)) expect(modeOf(file)).toBe(0o600);
  }, 120_000);

  test("fail-closed Claude installs (HOOK_SHIM_FAIL=closed in client.env, and in the environment) use the command for every event, like the open ones (ADR 0008)", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    mkdirSync(m.confDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(m.confDir, "client.env"), "HOOK_SHIM_FAIL=closed\n", { mode: 0o600 });
    expect((await install(front, m)).code).toBe(0);
    expect(clientEnv(m)).toContain("HOOK_SHIM_FAIL=closed\n");
    aotTools(m);
    expect(handler(m, "SessionStart")).toMatchObject({ type: "command", args: ["hook", "claude", "SessionStart"] });
    for (const groups of Object.values(claudeHooks(m))) for (const g of groups) for (const h of g.hooks) expect(h.type).toBe("command");
    // the same with the closed flag only in the process environment of the install
    const front2 = await startFront();
    const m2 = await machineFor(front2, 1, (x) => ({ ...x.env, HOOK_SHIM_FAIL: "closed" }));
    expect((await install(front2, m2)).code).toBe(0);
    aotTools(m2);
    for (const q of [...front.queries, ...front2.queries]) expect(q).not.toContain("fail=");
  }, 120_000);

  test("after an install and a hook, nothing of ours listens on a TCP port: the agent has its unix socket only, and no unit names an address", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    // a hook starts the agent on demand (the stub user manager does not hold the socket)
    const bin = join(stateOf(m), "current", "bin", "harness-hooks");
    const p = Bun.spawn([bin, "hook", "claude", "PreToolUse"], { env: m.env, stdin: new Blob([JSON.stringify({ hook_event_name: "PreToolUse", session_id: "no-tcp", tool_name: "Bash", tool_input: { command: "ls" } })]), stdout: "pipe", stderr: "pipe" });
    await Promise.all([new Response(p.stdout).text(), p.exited]);
    // this machine's agent: its state directory is unique to the machine
    const pids = Bun.spawnSync(["pgrep", "-f", `${stateOf(m)}/versions/[0-9]+/bin/harness-hooks agent`]).stdout.toString().split("\n").filter(Boolean).map(Number);
    expect(pids.length).toBeGreaterThan(0);
    expect(tcpListenersOf(pids.flatMap(processTree))).toEqual([]);
    expect(existsSync(join(m.runtime, "harness-hooks", "agent.sock"))).toBe(true);
    // no unit, no config line and no state file of this install names a loopback address, a port or a key
    const units = join(m.home, ".config", "systemd", "user");
    for (const name of existsSync(units) ? readdirSync(units) : []) expect(read(join(units, name))).not.toMatch(/ListenStream=[0-9.]+:|relay/);
    expect(clientEnv(m)).not.toMatch(/RELAY|PORT/);
    expect(existsSync(join(m.confDir, "relay.key"))).toBe(false);
  }, 120_000);

  test("Codex gets the binary as the command for every event", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    const hooks = JSON.parse(read(join(m.home, ".codex", "hooks.json"))).hooks as Record<string, { hooks: { command: string }[] }[]>;
    const events = Object.keys(hooks);
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) expect(hooks[event]![0]!.hooks[0]!.command).toBe(`${stateOf(m)}/current/bin/harness-hooks hook codex ${event}`);
  }, 120_000);

  test("Antigravity refresh and rollback follow agy's negotiated transport and protect user edits", async () => {
    const front = await startFront();
    const m = makeMachine(["agy"]);
    const script = join(m.stateDir, "current", "install.sh");
    const file = join(m.home, ".gemini", "config", "hooks.json");
    const command = () => JSON.parse(read(file))["harness-hooks"].PreToolUse[0].hooks[0].command;
    const aot = `${m.stateDir}/current/bin/harness-hooks hook antigravity PreToolUse`;
    setVersion(m, "agy", "1.6.7+local");
    await front.plug(bundleWithBinary(1));
    const withRuntime = m.env;
    m.env = noRuntime(m);
    expect((await install(front, m, ["--apply", "--harness", "antigravity"])).code).toBe(0);
    expect(new URLSearchParams(front.queries[0]).get("antigravity")).toBe("1.6.7+local");
    expect(command()).toBe(aot);
    expect(clientEnv(m)).not.toContain("HOOK_RUNTIME");
    m.env = withRuntime;
    await front.plug(buildBundle({ serial: 2 }));
    const partial = await sh([script, "--refresh", "--harness", "codex", "--apply"], m.env);
    expect(partial.code).toBe(1);
    expect(partial.stderr).toContain("Include antigravity");
    expect(serialOf(m)).toBe("1");
    // A session with the original command must still fail closed when a shim-only bundle replaces the binary.
    expect((await sh([script, "--refresh", "--apply"], m.env)).code).toBe(0);
    expect(clientEnv(m)).not.toContain("HOOK_BIN=");
    const cached = await sh(["-c", aot], {
      ...noRuntime(m), HOOK_CLIENT_ENV: join(m.home, "missing.env"), HOOK_SHIM_FAIL: "closed", HOOK_SHIM_DENY_REASON: "offline",
    }, JSON.stringify({ hookEventName: "PreToolUse" }));
    expect(cached.code).toBe(0);
    expect(JSON.parse(cached.stdout)).toEqual({ decision: "deny", reason: "offline" });
    setVersion(m, "agy", "1.6.4");
    await front.plug(bundleWithBinary(2));
    expect((await sh([script, "--refresh", "--apply"], m.env)).code).toBe(0);
    expect(command()).toBe(`sh ${m.stateDir}/current/shim/run-shim.sh antigravity PreToolUse`);
    // The inverse swap must keep verified shim files and their runtime for sessions holding the shim command.
    const shim = join(m.stateDir, "current", "shim");
    const entry = join(shim, "run-shim.sh");
    const saved = read(entry);
    const moduleHash = sha(readFileSync(join(shim, "hook-shim.mjs")));
    const runtime = clientEnv(m).match(/^HOOK_RUNTIME=\/.+$/m)?.[0];
    expect(runtime).toBeDefined();
    writeFileSync(entry, "# changed\n");
    const refused = await sh([script, "--rollback", "--apply"], m.env);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("cannot verify and preserve the current shim");
    expect(serialOf(m)).toBe("2");
    writeFileSync(entry, saved);
    expect((await sh([script, "--rollback", "--apply"], m.env)).code).toBe(0);
    expect(command()).toBe(aot);
    expect(read(entry)).toBe(saved);
    expect(sha(readFileSync(join(shim, "hook-shim.mjs")))).toBe(moduleHash);
    expect(clientEnv(m)).toContain(runtime!);
    expect((await sh([script, "--check"], m.env)).code).toBe(0);
    const edited = read(file).replace("hook antigravity PreToolUse", "my-command");
    writeFileSync(file, edited);
    expect((await sh([script, "--check"], m.env)).code).toBe(1);
    expect((await sh([script, "--refresh", "--apply"], m.env)).code).toBe(1);
    expect(serialOf(m)).toBe("1");
    expect((await sh([script, "--uninstall", "--apply"], m.env)).code).toBe(0);
    expect(read(file)).toBe(edited);
  }, 120_000);

  test("--refresh negotiates again when a harness reports a new version: Claude on an old version falls back to the shim", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    aotTools(m);
    const before = JSON.parse(read(join(stateOf(m), "rendered", "claude-marketplace", "harness-hooks", ".claude-plugin", "plugin.json"))).version as string;
    setVersion(m, "claude", OLD_CLAUDE_VERSION);
    const r = await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env);
    expect(r.code).toBe(0);
    expect(read(join(stateOf(m), "negotiated"))).toContain(`claude=${OLD_CLAUDE_VERSION}`);
    expect(handler(m, "PreToolUse")).toMatchObject({ type: "command", command: "sh" });
    const after = JSON.parse(read(join(stateOf(m), "rendered", "claude-marketplace", "harness-hooks", ".claude-plugin", "plugin.json"))).version as string;
    expect(after).not.toBe(before);
    expect(clientEnv(m)).toMatch(/^HOOK_RUNTIME=\//m);
  }, 120_000);

  test("the installed binary starts the daily refresh at SessionStart, which re-negotiates after a harness upgrade", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    aotTools(m);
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
    for (let i = 0; i < 100 && handler(m, "PreToolUse").command !== "sh"; i++) await Bun.sleep(100);
    expect(handler(m, "PreToolUse")).toMatchObject({ type: "command", command: "sh" });
  }, 120_000);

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
    expect(env).not.toContain("HOOK_RELAY");
    expect(handler(m, "PreToolUse")).toMatchObject({ type: "command", command: "sh" });
    const codex = read(join(m.home, ".codex", "hooks.json"));
    expect(codex).toContain(`sh ${stateOf(m)}/current/shim/run-shim.sh codex SessionStart`);
  }, 120_000);

  test("--check passes on the binary path with no runtime, and --rollback goes back and forth", async () => {
    const front = await startFront();
    const m = await machineFor(front, 1, noRuntime);
    expect((await install(front, m)).code).toBe(0);
    await front.plug(bundleWithBinary(2));
    expect((await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env)).code).toBe(0);
    expect(serialOf(m)).toBe("2");
    const check = await sh([join(stateOf(m), "current", "install.sh"), "--check"], m.env);
    expect({ code: check.code, out: check.stdout }).toMatchObject({ code: 0 });
    expect(check.stdout).not.toContain("relay");
    const back = await sh([join(stateOf(m), "current", "install.sh"), "--rollback", "--apply"], m.env);
    expect({ code: back.code, stderr: back.stderr }).toEqual({ code: 0, stderr: "" });
    expect(serialOf(m)).toBe("1");
    expect((await sh([join(stateOf(m), "current", "install.sh"), "--check"], m.env)).code).toBe(0);
  }, 120_000);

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
  }, 120_000);
});
