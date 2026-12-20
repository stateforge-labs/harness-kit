import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { EnvVar, processEnv } from "@stateforge-labs/harness-hooks";
import { eventually, hookEnvNames, startServer, type RunningServer } from "./harness.ts";
import { buildBundle, installKit, type InstallKit } from "./install-kit.ts";
import { fixture, variant } from "./kit.ts";
import { reapAfterAll } from "../reap-children.ts";

reapAfterAll();

const RUN_SHIM = join(import.meta.dir, "..", "..", "install", "run-shim.sh");
const ENG_EVENTS = ["PostToolUse", "PreToolUse", "SessionStart", "SubagentStart", "SubagentStop"];
const PLUGIN = "claude-marketplace/harness-hooks";
const ROOT_VAR = "${CLAUDE_PLUGIN_ROOT}";
const DETACH_DEADLINE_MS = 3_000;
const SLOW_REFRESH_S = 5;

const dirs: string[] = [];
const kits: InstallKit[] = [];
let server: RunningServer;
beforeAll(async () => {
  server = await startServer();
});
afterAll(async () => {
  await server.stop();
  await Promise.all(kits.map((k) => k.cleanup()));
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "harness-hooks-bundle-"));
  dirs.push(d);
  return d;
}

async function kit(serial: number): Promise<InstallKit> {
  const k = await installKit({ serial });
  kits.push(k);
  return k;
}

async function tree(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    out.set(relative(dir, full), Buffer.from(await readFile(full)).toString("base64"));
  }
  return new Map([...out].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function cleanEnv(extra: Record<string, string>): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...processEnv() };
  for (const k of Object.keys(env)) if (hookEnvNames.has(k) || k.startsWith("XDG_") || k === "CLAUDE_PLUGIN_ROOT" || k === "SOURCE_DATE_EPOCH" || k.startsWith("CI_")) delete env[k];
  return { ...env, ...extra };
}

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

async function run(cmd: string[], stdin: string, env: Record<string, string>): Promise<Run> {
  const started = performance.now();
  const proc = Bun.spawn(cmd, { env: cleanEnv(env), stdin: new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  return { code, stdout, stderr, ms: performance.now() - started };
}

async function logged(sessionId: string): Promise<string> {
  return await eventually(async () => {
    const f = Bun.file(server.logFile);
    return ((await f.exists()) ? await f.text() : "").split("\n").find((l) => l.includes(sessionId));
  });
}

interface PluginHooks {
  hooks: Record<string, { matcher?: string; hooks: { type: string; command: string; args: string[]; timeout: number }[] }[]>;
}

describe("e2e: build-install", () => {
  test("two builds of one commit and serial are byte-equal, and the manifest lists every other file with its hash", async () => {
    const a = await buildBundle({ serial: 7 });
    const b = await buildBundle({ serial: 7 });
    dirs.push(a.root, b.root);
    const [ta, tb] = await Promise.all([tree(a.out), tree(b.out)]);
    expect([...ta.keys()]).toEqual([...tb.keys()]);
    for (const [path, bytes] of ta) expect(tb.get(path)).toBe(bytes);

    const manifest = JSON.parse(Buffer.from(ta.get("manifest.json")!, "base64").toString("utf8")) as {
      schema: number; name: string; version: string; serial: number; commit: string; built_at: string;
      files: { path: string; sha256: string; size: number }[];
    };
    expect(manifest).toMatchObject({ schema: 1, name: "harness-hooks", serial: 7, built_at: "2026-12-18T00:00:00Z" });
    expect(manifest).not.toHaveProperty("not_after");
    expect(manifest.commit).toMatch(/^[0-9a-f]{40}$/);
    const paths = manifest.files.map((f) => f.path);
    expect(paths).toEqual([...paths].sort());
    expect(paths).not.toContain("manifest.json");
    expect(ta.has("manifest.json.sig")).toBe(false);
    expect(new Set(paths)).toEqual(new Set([...ta.keys()].filter((p) => p !== "manifest.json")));
    for (const f of manifest.files) {
      const bytes = await readFile(join(a.out, f.path));
      expect(bytes.length).toBe(f.size);
      expect(new Bun.CryptoHasher("sha256").update(bytes).digest("hex")).toBe(f.sha256);
    }
    for (const required of ["install.sh", "shim/run-shim.sh", "shim/hook-shim.mjs", "opencode/harness-hooks.js", "opencode/loader.js", "codex/hooks.json.tmpl", "claude-marketplace/.claude-plugin/marketplace.json", `${PLUGIN}/.claude-plugin/plugin.json`, `${PLUGIN}/hooks/hooks.json`, `${PLUGIN}/shim/hook-shim.mjs`, `${PLUGIN}/shim/run-shim.sh`]) {
      expect(paths).toContain(required);
    }
  });

  test("CI joins one build per platform: --binaries-from gives the same bundle byte for byte, and refuses a missing binary or its own output directory", async () => {
    const one = await buildBundle({ serial: 7, platforms: "linux-x64" });
    dirs.push(one.root);
    const joined = await buildBundle({ serial: 7, platforms: "linux-x64", binariesFrom: one.out });
    dirs.push(joined.root);
    const [ta, tb] = await Promise.all([tree(one.out), tree(joined.out)]);
    expect([...tb.keys()]).toEqual([...ta.keys()]);
    for (const [path, bytes] of ta) expect(tb.get(path)).toBe(bytes);
    expect(ta.has("bin/linux-x64/harness-hooks.gz")).toBe(true);

    await expect(buildBundle({ serial: 7, platforms: "linux-x64,linux-arm64", binariesFrom: one.out })).rejects.toThrow("bin/linux-arm64/harness-hooks.gz is missing");
    await expect(buildBundle({ serial: 7, platforms: "linux-x64", binariesFrom: one.out, out: one.out })).rejects.toThrow("must not be the --out directory");
    expect(existsSync(join(one.out, "bin", "linux-x64", "harness-hooks.gz"))).toBe(true);
  });

  test("the build time comes from SOURCE_DATE_EPOCH", async () => {
    const a = await buildBundle({ serial: 1, epoch: "1000000000" });
    dirs.push(a.root);
    const manifest = JSON.parse(await readFile(join(a.out, "manifest.json"), "utf8")) as { built_at: string };
    expect(manifest.built_at).toBe("2001-09-09T01:46:40Z");
  });

  test("two serials give different plugin versions of <package version>+<serial>, and the manifest carries the serial", async () => {
    const [one, two] = await Promise.all([buildBundle({ serial: 11 }), buildBundle({ serial: 12 })]);
    dirs.push(one.root, two.root);
    const version = (JSON.parse(await readFile(join(import.meta.dir, "..", "..", "..", "hooks", "package.json"), "utf8")) as { version: string }).version;
    const plugin = async (out: string) => JSON.parse(await readFile(join(out, PLUGIN, ".claude-plugin", "plugin.json"), "utf8")) as { name: string; version: string };
    expect(await plugin(one.out)).toMatchObject({ name: "harness-hooks", version: `${version}+11` });
    expect(await plugin(two.out)).toMatchObject({ name: "harness-hooks", version: `${version}+12` });
    for (const file of ["shim/hook-shim.mjs", "opencode/harness-hooks.js"]) {
      expect(await readFile(join(one.out, file), "utf8")).toContain(`${version}+11`);
      expect(await readFile(join(two.out, file), "utf8")).toContain(`${version}+12`);
    }
    const market = JSON.parse(await readFile(join(one.out, "claude-marketplace/.claude-plugin/marketplace.json"), "utf8")) as { name: string; plugins: { name: string; source: string }[] };
    expect(market.name).toBe("harness-hooks");
    expect(market.plugins).toEqual([expect.objectContaining({ name: "harness-hooks", source: "./harness-hooks" })]);
    expect((JSON.parse(await readFile(join(two.out, "manifest.json"), "utf8")) as { serial: number }).serial).toBe(12);
  });

  test("the Codex template has the five eng events, no worktree hooks, and is identical for two serials", async () => {
    const [one, two] = await Promise.all([buildBundle({ serial: 21 }), buildBundle({ serial: 22 })]);
    dirs.push(one.root, two.root);
    const a = await readFile(join(one.out, "codex/hooks.json.tmpl"), "utf8");
    expect(a).toBe(await readFile(join(two.out, "codex/hooks.json.tmpl"), "utf8"));
    expect(a).not.toContain("Worktree");
    const hooks = (JSON.parse(a) as { hooks: Record<string, { matcher?: string; hooks: { type: string; command: string }[] }[]> }).hooks;
    expect(Object.keys(hooks).sort()).toEqual(ENG_EVENTS);
    for (const [event, groups] of Object.entries(hooks)) {
      expect(groups[0]!.hooks).toEqual([{ type: "command", command: `sh @STATE@/current/shim/run-shim.sh codex ${event}` }]);
    }
  });

  test("the Codex template carries the same tool matchers as the Claude plugin, so other tool calls cost nothing", async () => {
    const k = await buildBundle({ serial: 23 });
    dirs.push(k.root);
    const codex = (JSON.parse(await readFile(join(k.out, "codex/hooks.json.tmpl"), "utf8")) as PluginHooks).hooks;
    const claude = (JSON.parse(await readFile(join(k.out, PLUGIN, "hooks/hooks.json"), "utf8")) as PluginHooks).hooks;
    for (const event of ENG_EVENTS) expect({ event, matcher: codex[event]![0]!.matcher }).toEqual({ event, matcher: claude[event]![0]!.matcher });
    expect(codex.PreToolUse![0]!.matcher).toBe("Agent|Bash");
    expect(codex.PostToolUse![0]!.matcher).toBe("Agent");
    for (const event of ["SessionStart", "SubagentStart", "SubagentStop"]) expect(codex[event]![0]!.matcher).toBeUndefined();
  });

  test("in a CI image with no git the build needs only CI_COMMIT_SHA and SOURCE_DATE_EPOCH", async () => {
    const root = await tempDir();
    const noGit = join(root, "empty-path");
    await mkdir(noGit);
    const env = { PATH: noGit, BUN_OPTIONS: "--conditions=stateforge-source", CI_PIPELINE_IID: "41", CI_COMMIT_SHA: "ab".repeat(20) };
    const script = join(import.meta.dir, "..", "..", "scripts", "build-install.ts");
    const built = await run([process.execPath, script, "--out", join(root, "out"), "--platforms", "none"], "", { ...env, SOURCE_DATE_EPOCH: "1800000000" });
    expect(built.stderr).toBe("");
    expect(built.code).toBe(0);
    const manifest = JSON.parse(await readFile(join(root, "out", "manifest.json"), "utf8")) as { serial: number; commit: string; built_at: string };
    expect(manifest).toMatchObject({ serial: 41, commit: "ab".repeat(20), built_at: "2027-01-15T08:00:00Z" });
    const unset = await run([process.execPath, script, "--out", join(root, "out2"), "--platforms", "none"], "", env);
    expect(unset.code).toBe(2);
    expect(unset.stderr).toContain("SOURCE_DATE_EPOCH");
    expect(unset.stderr).not.toContain("Executable not found");
  });

  test("the bundle is not signed, and a changed byte in a listed file no longer matches its manifest sha256", async () => {
    const k = await kit(31);
    expect(existsSync(join(k.dir, "manifest.json.sig"))).toBe(false);
    const manifest = JSON.parse(await readFile(join(k.dir, "manifest.json"), "utf8")) as { files: { path: string; sha256: string }[] };
    const entry = manifest.files.find((f) => f.path === "install.sh")!;
    const bytes = await readFile(join(k.dir, "install.sh"));
    const sha = (data: Uint8Array) => new Bun.CryptoHasher("sha256").update(data).digest("hex");
    expect(sha(bytes)).toBe(entry.sha256);
    expect(sha(Buffer.concat([bytes, Buffer.from("# tampered\n")]))).not.toBe(entry.sha256);
  });
});

describe("e2e: the Claude plugin hooks.json through the real server", () => {
  const roots = ["plugin", "plugin dir with space"];
  for (const rootName of roots) {
    test(`every command runs in exec form with CLAUDE_PLUGIN_ROOT in "${rootName}", posts a fixture and prints the server's answer`, async () => {
      const k = await kit(41);
      const parent = await tempDir();
      const pluginRoot = join(parent, rootName);
      await cp(join(k.dir, PLUGIN), pluginRoot, { recursive: true });
      const home = await tempDir();
      const hooks = (JSON.parse(await readFile(join(pluginRoot, "hooks", "hooks.json"), "utf8")) as PluginHooks).hooks;
      expect(Object.keys(hooks).sort()).toEqual(ENG_EVENTS);
      for (const [event, groups] of Object.entries(hooks)) {
        const handler = groups[0]!.hooks[0]!;
        expect(handler.type).toBe("command");
        expect(handler.command).toBe("sh");
        expect(handler.args).toEqual([`${ROOT_VAR}/shim/run-shim.sh`, "claude", event]);
        const payload = variant(fixture("claude", event), {}, `bundle-${crypto.randomUUID()}`);
        const argv = [handler.command, ...handler.args.map((a) => a.replaceAll(ROOT_VAR, pluginRoot))];
        const r = await run(argv, JSON.stringify(payload), {
          CLAUDE_PLUGIN_ROOT: pluginRoot,
          HOME: home,
          [EnvVar.HookUrl]: server.base,
          HOOK_RUNTIME: process.execPath,
        });
        expect(r.code).toBe(0);
        expect(r.stderr).toBe("");
        const answer = JSON.parse(r.stdout) as Record<string, unknown>;
        expect(typeof answer).toBe("object");
        if (event === "SessionStart") expect(JSON.stringify(answer)).toContain("additionalContext");
        const line = await logged(payload.session_id);
        expect(line).toContain(`"harness":"claude"`);
        expect(line).toContain(event);
      }
    });
  }
});

describe("e2e: run-shim.sh", () => {
  async function machine(clientEnv?: string, mode = 0o600): Promise<{ home: string; state: string; conf: string; env: Record<string, string> }> {
    const home = await tempDir();
    const conf = join(home, ".config", "harness-hooks");
    const state = join(home, ".local", "share", "harness-hooks");
    await mkdir(conf, { recursive: true, mode: 0o700 });
    if (clientEnv !== undefined) {
      await writeFile(join(conf, "client.env"), clientEnv, { mode });
      await chmod(join(conf, "client.env"), mode);
    }
    return { home, state, conf, env: { HOME: home, [EnvVar.HookUrl]: server.base } };
  }

  async function shimDir(): Promise<string> {
    const k = await kit(51);
    const dir = await tempDir();
    await cp(join(k.dir, "shim"), dir, { recursive: true });
    return dir;
  }

  const sessionStart = () => JSON.stringify(variant(fixture("claude", "SessionStart"), {}, `runshim-${crypto.randomUUID()}`));

  test("with no runtime it prints {} , exits 0 and leaves the no-runtime marker", async () => {
    const m = await machine();
    const dir = await shimDir();
    const r = await run(["sh", join(dir, "run-shim.sh"), "claude", "PreToolUse"], "{}", m.env);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("{}");
    expect(r.stderr).toBe("");
    expect((await stat(join(m.state, "no-runtime"))).isFile()).toBe(true);
  });

  test("HOOK_RUNTIME from client.env is used, parsed and never evaluated, and the marker is cleared", async () => {
    const dir = await shimDir();
    const m = await machine(`# comment\n\nHOOK_RUNTIME=${process.execPath}\n`);
    await mkdir(m.state, { recursive: true });
    await writeFile(join(m.state, "no-runtime"), "");
    const payload = variant(fixture("claude", "SessionStart"), {}, `runshim-${crypto.randomUUID()}`);
    const r = await run(["sh", join(dir, "run-shim.sh"), "claude", "SessionStart"], JSON.stringify(payload), { HOME: m.home, [EnvVar.HookUrl]: server.base });
    expect(r.code).toBe(0);
    expect(JSON.stringify(JSON.parse(r.stdout))).toContain("additionalContext");
    await logged(payload.session_id);
    expect(await Bun.file(join(m.state, "no-runtime")).exists()).toBe(false);

    const marker = join(await tempDir(), "pwned");
    const evil = await machine(`HOOK_RUNTIME=$(touch ${marker})\n`);
    const e = await run(["sh", join(dir, "run-shim.sh"), "claude", "Stop"], "{}", evil.env);
    expect(e.stdout.trim()).toBe("{}");
    expect(await Bun.file(marker).exists()).toBe(false);
  });

  test("a client.env that others can write, or that is a symlink, is ignored", async () => {
    const dir = await shimDir();
    const loose = await machine(`HOOK_RUNTIME=${process.execPath}\n`, 0o666);
    expect((await run(["sh", join(dir, "run-shim.sh"), "claude", "Stop"], "{}", loose.env)).stdout.trim()).toBe("{}");
    expect((await stat(join(loose.state, "no-runtime"))).isFile()).toBe(true);

    const linked = await machine();
    const real = join(await tempDir(), "real.env");
    await writeFile(real, `HOOK_RUNTIME=${process.execPath}\n`, { mode: 0o600 });
    await symlink(real, join(linked.conf, "client.env"));
    expect((await run(["sh", join(dir, "run-shim.sh"), "claude", "Stop"], "{}", linked.env)).stdout.trim()).toBe("{}");
  });

  test("a SessionStart returns to EOF at once while the detached refresh is still running, once a day", async () => {
    const dir = await shimDir();
    const m = await machine();
    const log = join(m.home, "refresh.log");
    await mkdir(join(m.state, "current"), { recursive: true });
    await writeFile(join(m.state, "current", "install.sh"), `#!/bin/sh\nsleep ${SLOW_REFRESH_S}\necho "$@" >>"${log}"\n`);
    const env = { ...m.env, HOOK_RUNTIME: process.execPath };
    const payload = sessionStart();

    const first = await run(["sh", join(dir, "run-shim.sh"), "claude", "SessionStart"], payload, env);
    expect(first.code).toBe(0);
    expect(first.ms).toBeLessThan(DETACH_DEADLINE_MS);
    expect(JSON.stringify(JSON.parse(first.stdout))).toContain("additionalContext");
    expect(first.stderr).toBe("");
    expect((await stat(join(m.state, "refresh.attempt"))).isFile()).toBe(true);
    expect(await Bun.file(log).exists()).toBe(false);

    const second = await run(["sh", join(dir, "run-shim.sh"), "claude", "SessionStart"], payload, env);
    expect(second.ms).toBeLessThan(DETACH_DEADLINE_MS);
    const other = await run(["sh", join(dir, "run-shim.sh"), "claude", "PreToolUse"], JSON.stringify(variant(fixture("claude", "PreToolUse"))), { ...env, [EnvVar.HookUrl]: server.base, HOOK_REFRESH_INTERVAL_S: "0" });
    expect(other.ms).toBeLessThan(DETACH_DEADLINE_MS);

    const text = await eventually(async () => {
      const f = Bun.file(log);
      return (await f.exists()) ? await f.text() : undefined;
    }, (SLOW_REFRESH_S + 10) * 1000);
    expect(text).toBe("--refresh --apply --quiet\n");
    await Bun.sleep(300);
    expect(await Bun.file(log).text()).toBe("--refresh --apply --quiet\n");
  });
});
