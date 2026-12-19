import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { compileBinary } from "../../scripts/lib/compile-binary.ts";
import { BOOTSTRAP_SH, INSTALL_SH, buildBundle, cleanupAll, filesUnder, install, makeMachine, serialOf, sh, startFront, temp, type Front, type Machine } from "./installer-kit.ts";

// G13 (contract C4, C6): install.sh negotiates with the server, installs the platform binary and renders the hook files per transport.
// The binary is the real one (contract C3), compiled here with the build's flags for this machine's platform.

afterAll(cleanupAll);

const PLATFORM = `${process.platform === "darwin" ? "darwin" : "linux"}-${process.arch === "arm64" ? "arm64" : "x64"}`;
const CLAUDE_VERSION = "2.1.353";
const CODEX_VERSION = "0.177.4";
const OLD_CLAUDE_VERSION = "1.0.0";
const HEX64 = /^[0-9a-f]{64}$/;
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

let binary: Uint8Array<ArrayBuffer>;
beforeAll(async () => {
  const dir = temp("installer-g13-binary");
  const out = join(dir, "harness-hooks");
  await compileBinary(`bun-${PLATFORM}`, out, "0.0.0-test");
  const bytes = readFileSync(out);
  binary = new Uint8Array(bytes.length);
  binary.set(bytes);
}, 120_000);

/** A real bundle plus the platform binary, with the manifest.json fields the contract adds (platform, unpacked_sha256, unpacked_size). */
function bundleWithBinary(serial: number): string {
  return buildBundle({
    serial,
    edit(dir) {
      const gz = Bun.gzipSync(binary, { level: 9 });
      const path = `bin/${PLATFORM}/harness-hooks.gz`;
      mkdirSync(join(dir, "bin", PLATFORM), { recursive: true });
      writeFileSync(join(dir, path), gz);
      const file = join(dir, "manifest.json");
      const manifest = JSON.parse(readFileSync(file, "utf8")) as { files: Record<string, unknown>[] };
      manifest.files.push({ path, sha256: sha(gz), size: gz.length, platform: PLATFORM, unpacked_sha256: sha(binary), unpacked_size: binary.length });
      manifest.files.sort((a, b) => ((a.path as string) < (b.path as string) ? -1 : 1));
      writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
    },
  });
}

/** What the machine's harnesses report for `--version`, and the other behaviour of the stub (it logs what else it is given). */
function setVersion(m: Machine, name: string, version: string): void {
  const file = join(m.bin, name);
  const body = readFileSync(file, "utf8").split("\n").filter((line) => !line.includes("--version")).join("\n");
  const [shebang, ...rest] = body.split("\n");
  writeFileSync(file, [shebang, `[ "\${1:-}" = --version ] && { echo "${version} (${name})"; exit 0; }`, ...rest].join("\n"));
  chmodSync(file, 0o755);
}

const COMMANDS = ["sh", "curl", "gzip", "sha256sum", "cat", "cut", "tr", "sed", "grep", "find", "mktemp", "mkdir", "rmdir", "chmod", "cp", "mv", "rm", "ln", "readlink", "cmp", "wc", "head", "tail", "id", "uname", "dirname", "basename", "date", "sleep", "touch", "od", "kill", "env", "timeout", "sort", "ls", "printf", "true", "false", "expr", "stat"];
/** A PATH with sh, curl, gzip, a sha256 tool and coreutils, and no node or bun. */
function bareTools(): string {
  const dir = temp("installer-g13-tools");
  for (const name of COMMANDS) {
    const found = Bun.which(name, { PATH: "/usr/bin:/bin" });
    if (found) symlinkSync(found, join(dir, name));
  }
  return dir;
}
const noRuntime = (m: Machine): Record<string, string> => ({ ...m.env, PATH: `${m.bin}:${bareTools()}` });

async function machineFor(front: Front, serial = 1, env: (m: Machine) => Record<string, string> = (m) => m.env): Promise<Machine> {
  const m = makeMachine(["claude", "codex"]);
  setVersion(m, "claude", CLAUDE_VERSION);
  setVersion(m, "codex", CODEX_VERSION);
  await front.plug(bundleWithBinary(serial));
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
    expect(env).toMatch(/^HOOK_RELAY_PORT=(4[1-9][0-9]{3}|5[0-9]{4}|6[0-5][0-9]{3})$/m);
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
    expect(handler(m, "SessionStart")).toEqual({ type: "command", command: `${stateOf(m)}/current/bin/harness-hooks hook claude SessionStart`, timeout: 10 });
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
