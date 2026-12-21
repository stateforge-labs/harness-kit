import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { CLAUDE_VERSION, CODEX_VERSION, PLATFORM, bundleWithBinary, changeBundleFile, prepareBinary, setVersion } from "./installer-binary-kit.ts";
import { startClaude } from "./claude-session-kit.ts";
import { installArgs, useTestScope, INSTALL_SH, cleanupAll, install, makeMachine, sh, startFront, temp, workingUserManager, type Front, type Machine } from "./installer-kit.ts";
import { reapAfterAll } from "../reap-children.ts";
import { expectOnlyPrebuiltCommands } from "./installer-upgrade-kit.ts";

reapAfterAll();

// The old checkout installer's http hooks, the modes of what an agent reads, and a failed preparation (split from installer-upgrade.test.ts).
afterAll(cleanupAll);
useTestScope();
beforeAll(prepareBinary, 120_000);

describe("e2e: the old checkout installer's http hooks are replaced by the prebuilt command (ADR 0008)", () => {
  const USER_HTTP = { type: "http", url: "https://example.invalid/their/webhook", timeout: 5 };
  const USER_CMD = { type: "command", command: "/usr/bin/true user-own" };
  const OLD_EVENTS: Array<[string, number]> = [["SubagentStart", 10], ["PreToolUse", 10], ["PostToolUse", 10], ["SubagentStop", 10], ["WorktreeCreate", 60], ["Notification", 10]];
  /** What `install.ts claude` printed before ADR 0008: one group per event, no matcher, an http handler to <url>/hook (or /hook/claude). */
  const oldBlock = (url: string) => ({
    ...Object.fromEntries(OLD_EVENTS.map(([event, timeout], i) => [event, [{ hooks: [{ type: "http", url: i % 2 === 0 ? `${url}/hook` : `${url}/hook/claude`, timeout }] }]])),
  });
  const withOld = (url: string, claudeDir: string): void => {
    const file = join(claudeDir, "settings.json");
    const doc = JSON.parse(readFileSync(file, "utf8")) as { hooks?: Record<string, unknown[]> } & Record<string, unknown>;
    const hooks: Record<string, unknown[]> = { ...(doc.hooks ?? {}) };
    for (const [event, groups] of Object.entries(oldBlock(url))) hooks[event] = [...(hooks[event] ?? []), ...groups];
    hooks.PreToolUse = [...(hooks.PreToolUse ?? []), { matcher: "Bash", hooks: [USER_HTTP, USER_CMD] }];
    writeFileSync(file, `${JSON.stringify({ ...doc, hooks }, null, 2)}\n`);
  };
  const USER_ENTRIES = [`PreToolUse: ${JSON.stringify(USER_HTTP)}`, `PreToolUse: ${JSON.stringify(USER_CMD)}`];

  test("install removes the old http entries (this URL and the old default), says which, keeps the user's http and command hooks; --uninstall leaves them (nothing replaces them there)", async () => {
    const front = await startFront();
    const m = makeMachine(["claude", "codex"]);
    setVersion(m, "claude", CLAUDE_VERSION);
    setVersion(m, "codex", CODEX_VERSION);
    await front.plug(bundleWithBinary(1));
    workingUserManager(m);
    const claudeDir = join(m.home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, "settings.json"), '{ "theme": "dark" }\n');
    withOld(front.hooksUrl, claudeDir);
    // the old default URL form is recognised as well (a different url than this install's)
    const file = join(claudeDir, "settings.json");
    const doc = JSON.parse(readFileSync(file, "utf8")) as { hooks: Record<string, unknown[]> };
    doc.hooks.Setup = [{ hooks: [{ type: "http", url: "http://127.0.0.1:8787/hook", timeout: 10 }] }];
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
    // the checker itself sees them as ours (an http entry of ours fails it)
    expect(() => expectOnlyPrebuiltCommands(m, claudeDir, USER_ENTRIES)).toThrow();

    const up = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect({ code: up.code, stderr: up.stderr }).toEqual({ code: 0, stderr: "" });
    for (const [event] of OLD_EVENTS) expect(up.stdout).toContain(`removed the old http hook (${event} `);
    expect(up.stdout).toContain("removed the old http hook (Setup http://127.0.0.1:8787/hook => removed, not covered by the eng hook set: Setup)");
    expect(up.stdout).not.toContain("their/webhook");
    expectOnlyPrebuiltCommands(m, claudeDir, USER_ENTRIES);
    const after = JSON.parse(readFileSync(file, "utf8")) as { theme: string; hooks: Record<string, unknown> };
    expect(after.theme).toBe("dark");
    expect(Object.keys(after.hooks)).toEqual(["PreToolUse"]);
    expect(after.hooks.PreToolUse).toEqual([{ matcher: "Bash", hooks: [USER_HTTP, USER_CMD] }]);

    // a second run changes nothing and says nothing about http hooks
    const again = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect(again.code).toBe(0);
    expect(again.stdout).not.toContain("old http hook");

    // --uninstall does not touch them: the plugin is removed there, so nothing would replace them
    withOld(front.hooksUrl, claudeDir);
    const withEntries = readFileSync(file, "utf8");
    const dry = await sh([join(m.stateDir, "current", "install.sh"), "--uninstall"], m.env);
    expect(dry.stdout).not.toContain("old http hook");
    const gone = await sh([join(m.stateDir, "current", "install.sh"), "--uninstall", "--apply"], m.env);
    expect({ code: gone.code, stderr: gone.stderr }).toEqual({ code: 0, stderr: "" });
    expect(gone.stdout).not.toContain("old http hook");
    const end = JSON.parse(readFileSync(file, "utf8")) as { theme: string; hooks: Record<string, unknown[]> };
    expect(end.theme).toBe("dark");
    expect(Object.keys(end.hooks).sort()).toEqual(Object.keys(JSON.parse(withEntries).hooks).sort());
  }, 300_000);

  test("a settings.json that is a symlink is left alone", async () => {
    const front = await startFront();
    const m = makeMachine(["claude", "codex"]);
    setVersion(m, "claude", CLAUDE_VERSION);
    setVersion(m, "codex", CODEX_VERSION);
    await front.plug(bundleWithBinary(1));
    workingUserManager(m);
    const claudeDir = join(m.home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    const real = join(m.home, "dotfiles-settings.json");
    writeFileSync(real, `${JSON.stringify({ hooks: oldBlock(front.hooksUrl) }, null, 2)}\n`);
    symlinkSync(real, join(claudeDir, "settings.json"));
    const before = readFileSync(real, "utf8");
    const up = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect(up.code).toBe(0);
    expect(lstatSync(join(claudeDir, "settings.json")).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toBe(before);
  }, 300_000);

  /** A machine whose Claude settings are written by the test; returns what the install said. */
  async function installOver(doc: Record<string, unknown>, mode = 0o600) {
    const front = await startFront();
    const m = makeMachine(["claude", "codex"]);
    setVersion(m, "claude", CLAUDE_VERSION);
    setVersion(m, "codex", CODEX_VERSION);
    await front.plug(bundleWithBinary(1));
    workingUserManager(m);
    const claudeDir = join(m.home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    const file = join(claudeDir, "settings.json");
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode });
    chmodSync(file, mode);
    return { front, m, claudeDir, file, original: readFileSync(file, "utf8"), run: () => install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH) };
  }
  const backupsOf = (claudeDir: string): string[] => readdirSync(claudeDir).filter((f) => f.startsWith("settings.json.harness-hooks-backup.")).sort();

  test("M1: only the exact form {type, url, timeout 10 or 60} goes; an entry with headers, allowedEnvVars, another key or another timeout is the user's and stays", async () => {
    const url = "http://127.0.0.1:8787/hook";
    const keep = [
      { type: "http", url, timeout: 10, headers: { Authorization: "Bearer $T" }, allowedEnvVars: ["T"] },
      { type: "http", url, timeout: 10, allowedEnvVars: ["T"] },
      { type: "http", url, timeout: 10, note: "mine" },
      { type: "http", url, timeout: 7 },
      { type: "http", url },
      { type: "http", url: `${url}/other`, timeout: 10 },
    ];
    // the exact entry sits in its own group (it goes) and in a group with the user's entries (it stays: not the group the old script wrote)
    const exact = { type: "http", url, timeout: 10 };
    const t = await installOver({ hooks: { SubagentStart: [{ hooks: [...keep, exact] }, { hooks: [exact] }] } });
    const up = await t.run();
    expect({ code: up.code, stderr: up.stderr }).toEqual({ code: 0, stderr: "" });
    const after = JSON.parse(readFileSync(t.file, "utf8")) as { hooks: { SubagentStart: Array<{ hooks: unknown[] }> } };
    expect(after.hooks.SubagentStart).toEqual([{ hooks: [...keep, exact] }]);
    expect(up.stdout.match(/removed the old http hook/g)).toHaveLength(1);
  }, 300_000);

  test("(a) a dry run (install and refresh without --apply) lists what --apply would remove and what it leaves, and writes nothing", async () => {
    const t = await installOver({ theme: "dark" });
    const first = await t.run();
    expect({ code: first.code, stderr: first.stderr }).toEqual({ code: 0, stderr: "" });
    const url = `${t.front.hooksUrl}/hook`;
    const old = { type: "http", url, timeout: 10 };
    const doc = JSON.parse(readFileSync(t.file, "utf8")) as { hooks?: Record<string, unknown> };
    doc.hooks = { SubagentStart: [{ hooks: [old] }], Stop: [{ matcher: "x", hooks: [old] }] };
    writeFileSync(t.file, `${JSON.stringify(doc, null, 2)}\n`);
    const before = readFileSync(t.file, "utf8");
    const backupsBefore = backupsOf(t.claudeDir);
    const dry = await install(t.front, t.m, ["--claude-config-dir", t.claudeDir], INSTALL_SH);
    expect({ code: dry.code, stderr: dry.stderr }).toEqual({ code: 0, stderr: "" });
    expect(dry.stdout).toContain(`would remove the old http hook (SubagentStart ${url} => replaced by the prebuilt command)`);
    expect(dry.stdout).toContain(`left the old http hook (Stop ${url} => left: the group has a matcher`);
    const dryRefresh = await sh([join(t.m.stateDir, "current", "install.sh"), "--refresh"], { ...t.m.env, HOOK_URL: t.front.hooksUrl });
    expect(dryRefresh.stdout).toContain("would remove the old http hook (SubagentStart");
    // nothing was written: the bytes are the same and no backup was made
    expect(readFileSync(t.file, "utf8")).toBe(before);
    expect(backupsOf(t.claudeDir)).toEqual(backupsBefore);
    // --apply then does what the dry run said
    const real = await t.run();
    expect(real.stdout).toContain(`removed the old http hook (SubagentStart ${url} => replaced by the prebuilt command)`);
  }, 300_000);

  test("M2a: nothing is removed from a settings file that does not enable the plugin after the merge (it was left alone)", async () => {
    const old = { hooks: { SubagentStart: [{ hooks: [{ type: "http", url: "http://127.0.0.1:8787/hook", timeout: 10 }] }] }, extraKnownMarketplaces: { "harness-hooks": { source: { source: "directory", path: "/somewhere/else" } } }, enabledPlugins: { "harness-hooks@harness-hooks": false } };
    const t = await installOver(old);
    const up = await t.run();
    expect(up.code).toBe(0);
    expect(up.stdout).toContain("left alone");
    expect(up.stdout).not.toContain("removed the old http hook");
    expect(up.stdout).not.toContain("replaced by the prebuilt command");
    expect(readFileSync(t.file, "utf8")).toBe(t.original);
    expect(backupsOf(t.claudeDir)).toEqual([]);
  }, 300_000);

  test("M2b: one true line per removed entry (covered, other tools, not in the eng set) and a backup of the file, kept and never overwritten", async () => {
    const entry = { type: "http", url: "http://127.0.0.1:8787/hook", timeout: 10 };
    const t = await installOver({ theme: "dark", hooks: { SubagentStart: [{ hooks: [entry] }], PreToolUse: [{ hooks: [entry] }, { matcher: "Agent|Bash", hooks: [entry] }], Stop: [{ hooks: [entry] }] } }, 0o640);
    const up = await t.run();
    expect({ code: up.code, stderr: up.stderr }).toEqual({ code: 0, stderr: "" });
    expect(up.stdout).toContain("old http hook (SubagentStart http://127.0.0.1:8787/hook => replaced by the prebuilt command)");
    expect(up.stdout).toContain("old http hook (PreToolUse http://127.0.0.1:8787/hook => removed; PreToolUse (tools other than Agent|Bash) is not covered by the eng hook set)");
    // a group with a matcher is not the group the old script wrote: it stays, and the line says so
    expect(up.stdout).toContain("left the old http hook (PreToolUse http://127.0.0.1:8787/hook => left: the group has a matcher");
    expect(up.stdout).toContain("old http hook (Stop http://127.0.0.1:8787/hook => removed, not covered by the eng hook set: Stop)");
    const backups = backupsOf(t.claudeDir);
    expect(backups).toHaveLength(1);
    const backup = join(t.claudeDir, backups[0]!);
    expect(up.stdout).toContain(backup);
    expect(readFileSync(backup, "utf8")).toBe(t.original);
    expect(lstatSync(backup).mode & 0o777).toBe(0o640);
    // a later change makes another backup; the first one is never overwritten
    const doc = JSON.parse(readFileSync(t.file, "utf8")) as { hooks?: Record<string, unknown[]> };
    doc.hooks = { ...(doc.hooks ?? {}), Stop: [{ hooks: [entry] }] };
    writeFileSync(t.file, `${JSON.stringify(doc, null, 2)}\n`);
    const later = await t.run();
    expect(later.code).toBe(0);
    const all = backupsOf(t.claudeDir);
    expect(all).toHaveLength(2);
    expect(readFileSync(backup, "utf8")).toBe(t.original);
  }, 300_000);

  test("no file that an agent runs or reads as hook configuration is group- or world-writable after an install and a refresh", async () => {
    const t = await installOver({ theme: "dark" });
    expect((await t.run()).code).toBe(0);
    const refreshed = await sh([join(t.m.stateDir, "current", "install.sh"), "--refresh", "--apply"], { ...t.m.env, HOOK_URL: t.front.hooksUrl });
    expect(refreshed.code).toBe(0);
    const writable: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) walk(path);
        else if ((lstatSync(path).mode & 0o022) !== 0) writable.push(path);
      }
    };
    for (const root of [join(t.m.stateDir, "rendered"), join(t.m.stateDir, "versions"), join(t.m.stateDir, "current", "claude-marketplace")]) if (existsSync(root)) walk(root);
    for (const file of [join(t.m.home, ".codex", "hooks.json"), join(t.claudeDir, "settings.json")]) if (existsSync(file) && (lstatSync(file).mode & 0o022) !== 0) writable.push(file);
    expect(writable).toEqual([]);
  }, 300_000);
});

describe("e2e: the http drop, the modes of what an agent reads, and a failed preparation", () => {
  async function machine(harnesses = ["claude", "codex", "opencode"]) {
    const front = await startFront();
    const m = makeMachine(harnesses);
    setVersion(m, "claude", CLAUDE_VERSION);
    setVersion(m, "codex", CODEX_VERSION);
    workingUserManager(m);
    const claudeDir = join(m.home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    return { front, m, claudeDir, file: join(claudeDir, "settings.json") };
  }
  const mode = (path: string): number => lstatSync(path).mode & 0o777;

  test("MAJOR-1: our key enabled with a foreign marketplace path: the old http entries stay, and the line says why (never 'replaced')", async () => {
    const { front, m, claudeDir, file } = await machine();
    await front.plug(bundleWithBinary(1));
    const entry = { type: "http", url: `${front.hooksUrl}/hook`, timeout: 10 };
    const doc = { enabledPlugins: { "harness-hooks@harness-hooks": true }, extraKnownMarketplaces: { "harness-hooks": { source: { source: "directory", path: "/somewhere/of/the/users/own" } } }, hooks: { SubagentStart: [{ hooks: [entry] }] } };
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
    const before = readFileSync(file, "utf8");
    const up = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect({ code: up.code, stderr: up.stderr }).toEqual({ code: 0, stderr: "" });
    expect(up.stdout).toContain("left alone");
    expect(up.stdout).toContain(`left the old http hook (SubagentStart ${front.hooksUrl}/hook => left: this file registers another marketplace for harness-hooks than the rendered one, so the prebuilt hooks are not what loads) in ${file}`);
    expect(up.stdout).not.toContain("replaced by the prebuilt command");
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(readdirSync(claudeDir).filter((f) => f.includes("backup"))).toEqual([]);
  }, 300_000);

  test("MINOR-1: the installer's rewrite of settings.json removes group and other write; a file it does not rewrite is only reported", async () => {
    const { front, m, claudeDir, file } = await machine();
    await front.plug(bundleWithBinary(1));
    writeFileSync(file, '{ "theme": "dark" }\n');
    chmodSync(file, 0o666);
    const first = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect({ code: first.code, stderr: first.stderr }).toEqual({ code: 0, stderr: "" });
    expect(mode(file)).toBe(0o644);
    // not rewritten now: the mode stays as the user has it, and it is reported
    chmodSync(file, 0o666);
    const second = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect(second.code).toBe(0);
    expect(second.stdout).toContain("unchanged");
    expect(mode(file)).toBe(0o666);
    expect(second.stderr).toContain(`${file} can be written by group or others`);
  }, 300_000);

  /** Every file under the dirs: its sha256 (a link: its target), sorted. */
  const state = (dirs: string[]): string => {
    const rows: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir).sort()) {
        const path = join(dir, name);
        const st = lstatSync(path);
        if (st.isSymbolicLink()) rows.push(`${path} -> ${readlinkSync(path)}`);
        else if (st.isDirectory()) {
          rows.push(`${path}/`);
          walk(path);
        } else rows.push(`${path} ${createHash("sha256").update(readFileSync(path)).digest("hex")} ${st.mode & 0o777}`);
      }
    };
    for (const dir of dirs) if (existsSync(dir)) walk(dir);
    return rows.join("\n");
  };

  test("MINOR-3: when the Claude hooks of the new version cannot be made ready, the installer stops before the swap and the old state is byte for byte as it was", async () => {
    const { front, m, claudeDir } = await machine();
    await front.plug(bundleWithBinary(1));
    const up = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect({ code: up.code, stderr: up.stderr }).toEqual({ code: 0, stderr: "" });
    const dirs = [join(m.home, ".local"), join(m.home, ".config"), join(m.home, ".codex"), claudeDir];
    const before = state(dirs);
    await front.plug(bundleWithBinary(2));
    const failed = await sh(installArgs(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH), { ...m.env, HOOK_TEST_SEAMS: "1", HOOK_TEST_FAIL_PREPARE: "1" });
    expect(failed.code).not.toBe(0);
    expect(failed.stderr).toContain("Nothing was changed");
    expect(state(dirs)).toBe(before);
    // a rollback that cannot prepare its target stops the same way
    const ok = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect(ok.code).toBe(0);
    const before2 = state(dirs);
    const rb = await sh([join(m.stateDir, "current", "install.sh"), "--rollback", "--apply"], { ...m.env, HOOK_URL: front.hooksUrl, HOOK_TEST_SEAMS: "1", HOOK_TEST_FAIL_PREPARE: "1" });
    expect(rb.code).not.toBe(0);
    expect(rb.stderr).toContain("Nothing was changed");
    expect(state(dirs)).toBe(before2);
  }, 300_000);

  const sha256 = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");
  const refreshArgs = (m: Machine, front: Front) => [join(m.stateDir, "current", "install.sh"), "--refresh", "--apply"] as const;

  test("a run that selects only Codex carries the wired OpenCode and Claude files, says so per harness, and a refresh then updates every wired harness", async () => {
    const { front, m, claudeDir } = await machine();
    await front.plug(bundleWithBinary(1));
    const full = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect({ code: full.code, stderr: full.stderr }).toEqual({ code: 0, stderr: "" });
    await front.plug(bundleWithBinary(2));
    const codexOnly = await install(front, m, ["--apply", "--harness", "codex", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect({ code: codexOnly.code, stderr: codexOnly.stderr }).toEqual({ code: 0, stderr: "" });
    expect(codexOnly.stdout).toContain("OpenCode (wired) stays at serial 1; run with --harness opencode to update it");
    expect(codexOnly.stdout).toContain("Claude (wired) stays at serial 1; run with --harness claude to update it");
    expect(codexOnly.stdout).not.toContain("Codex stays at serial");
    const v2 = join(m.stateDir, "versions", "2");
    expect(existsSync(join(v2, "opencode", "harness-hooks.js"))).toBe(true);
    expect(existsSync(join(v2, "claude-marketplace", "harness-hooks", "hooks", "hooks.json"))).toBe(true);
    // the record says only Codex; what is really installed says three
    expect(readFileSync(join(m.stateDir, "harnesses"), "utf8").trim()).toBe("codex");
    // serial 3 arrives: the automatic refresh brings every wired harness to it
    const bundle3 = bundleWithBinary(3);
    await front.plug(bundle3);
    const refreshed = await sh([...refreshArgs(m, front)], { ...m.env, HOOK_URL: front.hooksUrl });
    expect({ code: refreshed.code, stderr: refreshed.stderr }).toEqual({ code: 0, stderr: "" });
    expect(readlinkSync(join(m.stateDir, "current"))).toBe("versions/3");
    expect(refreshed.stdout).not.toContain("stays at serial");
    const v3 = join(m.stateDir, "versions", "3");
    expect(sha256(join(v3, "opencode", "harness-hooks.js"))).toBe(sha256(join(bundle3, "opencode", "harness-hooks.js")));
    expect(sha256(join(v3, "claude-template", "harness-hooks", "hooks", "hooks.json"))).toBe(sha256(join(bundle3, "claude-marketplace", "harness-hooks", "hooks", "hooks.json")));
    expect(readFileSync(join(m.stateDir, "harnesses"), "utf8").trim().split(",").sort()).toEqual(["claude", "codex", "opencode"]);
  }, 300_000);

  test("(a) the record and the real install disagree: a harness that is wired but not recorded is carried; one that is recorded but not detected as wired is carried too and the line says so", async () => {
    const { front, m, claudeDir } = await machine();
    await front.plug(bundleWithBinary(1));
    const full = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect(full.code).toBe(0);
    // the user removed the OpenCode loader by hand, but the record still names opencode
    rmSync(join(m.home, ".config", "opencode", "plugins", "harness-hooks.js"));
    writeFileSync(join(m.stateDir, "harnesses"), "claude,codex,opencode\n");
    await front.plug(bundleWithBinary(2));
    const run = await install(front, m, ["--apply", "--harness", "codex", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect({ code: run.code, stderr: run.stderr }).toEqual({ code: 0, stderr: "" });
    // not detected as wired, but the running version has its files: they are carried anyway, and the line says what detection found
    expect(run.stdout).toContain("OpenCode (not detected as wired) stays at serial 1");
    expect(existsSync(join(m.stateDir, "versions", "2", "opencode", "harness-hooks.js"))).toBe(true);
    expect(run.stdout).toContain("Claude (wired) stays at serial 1");
  }, 300_000);

  test("(c) a wired harness whose files are in neither version stops the run before the swap: nothing changed, byte for byte; selecting it is the way through", async () => {
    const { front, m, claudeDir } = await machine();
    await front.plug(bundleWithBinary(1));
    const first = await install(front, m, ["--apply", "--harness", "claude,codex", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect({ code: first.code, stderr: first.stderr }).toEqual({ code: 0, stderr: "" });
    // an OpenCode loader that this state directory did not install files for
    const loader = join(m.home, ".config", "opencode", "plugins", "harness-hooks.js");
    mkdirSync(join(m.home, ".config", "opencode", "plugins"), { recursive: true });
    writeFileSync(loader, "// harness-hooks-loader (installed by hand)\n");
    const dirs = [join(m.home, ".local"), join(m.home, ".config"), join(m.home, ".codex"), claudeDir];
    const before = state(dirs);
    await front.plug(bundleWithBinary(2));
    const stopped = await install(front, m, ["--apply", "--harness", "codex", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect(stopped.code).not.toBe(0);
    expect(stopped.stderr).toContain("OpenCode is installed and wired");
    expect(stopped.stderr).toContain("Nothing was changed");
    expect(state(dirs)).toBe(before);
    // selecting it is the exception
    const through = await install(front, m, ["--apply", "--harness", "codex,opencode", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect({ code: through.code, stderr: through.stderr }).toEqual({ code: 0, stderr: "" });
  }, 300_000);

  test("MAJOR-3: a harness wired through a link (a dotfile manager) is detected, carried by a selective run and keeps working", async () => {
    // each case: which file becomes a link, the selective run, and what must survive in the new version directory
    const cases: Array<{ name: string; link: (m: Machine, claudeDir: string, dotfiles: string) => void; harness: string; survives: string }> = [
      {
        name: "OpenCode loader",
        link: (m, _c, dot) => linkOut(join(m.home, ".config", "opencode", "plugins", "harness-hooks.js"), join(dot, "loader.js")),
        harness: "codex",
        survives: join("opencode", "harness-hooks.js"),
      },
      {
        name: "Codex hooks.json",
        link: (m, _c, dot) => linkOut(join(m.home, ".codex", "hooks.json"), join(dot, "hooks.json")),
        harness: "opencode",
        survives: join("codex", "hooks.json.tmpl"),
      },
      {
        name: "Claude settings.json",
        link: (_m, claudeDir, dot) => linkOut(join(claudeDir, "settings.json"), join(dot, "settings.json")),
        harness: "codex",
        survives: join("claude-marketplace", "harness-hooks", "hooks", "hooks.json"),
      },
    ];
    for (const c of cases) {
      const { front, m, claudeDir } = await machine();
      await front.plug(bundleWithBinary(1));
      const full = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
      expect({ name: c.name, code: full.code, stderr: full.stderr }).toEqual({ name: c.name, code: 0, stderr: "" });
      const dot = temp("dotfiles");
      c.link(m, claudeDir, dot);
      await front.plug(bundleWithBinary(2));
      const run = await install(front, m, ["--apply", "--harness", c.harness, "--claude-config-dir", claudeDir], INSTALL_SH);
      expect({ name: c.name, code: run.code }).toEqual({ name: c.name, code: 0 });
      expect({ name: c.name, kept: existsSync(join(m.stateDir, "versions", "2", c.survives)) }).toEqual({ name: c.name, kept: true });
      // the link itself was not written through
      expect({ name: c.name, link: lstatSync(c.name === "OpenCode loader" ? join(m.home, ".config", "opencode", "plugins", "harness-hooks.js") : c.name === "Codex hooks.json" ? join(m.home, ".codex", "hooks.json") : join(claudeDir, "settings.json")).isSymbolicLink() }).toEqual({ name: c.name, link: true });
    }
  }, 600_000);

  /** Moves `file` to `target` (a dotfiles directory) and leaves a link where it was. */
  function linkOut(file: string, target: string): void {
    writeFileSync(target, readFileSync(file));
    rmSync(file);
    symlinkSync(target, file);
  }

  test("B: put_file writes through an exclusive temp file: a link planted at the old predictable name or at a guessed name is never followed", async () => {
    const { front, m, claudeDir } = await machine();
    await front.plug(bundleWithBinary(1));
    const outside = temp("outside");
    const victim = join(outside, "victim.txt");
    writeFileSync(victim, "VICTIM\n");
    const dirs = [m.confDir, m.stateDir, join(m.home, ".codex"), join(m.home, ".config", "opencode", "plugins")];
    for (const dir of dirs) mkdirSync(dir, { recursive: true });
    // the installer's pid is known before it runs (the shell execs the script after a pause), so the old name `<dest>.tmp.<pid>` can be planted
    const pidFile = join(outside, "pid");
    const go = join(outside, "go");
    const args = installArgs(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
    const proc = Bun.spawn(["sh", "-c", 'printf %s "$$" > "$PID_FILE"; while [ ! -e "$GO_FILE" ]; do sleep 0.05; done; exec sh "$@"', "sh", ...args], { env: { ...m.env, PID_FILE: pidFile, GO_FILE: go }, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) await Bun.sleep(50);
    const pid = readFileSync(pidFile, "utf8").trim();
    const dests = [join(m.confDir, "client.env"), join(m.stateDir, "harnesses"), join(m.stateDir, "negotiated"), join(m.home, ".codex", "hooks.json"), join(m.home, ".config", "opencode", "plugins", "harness-hooks.js")];
    for (const dest of dests) {
      for (const name of [`${dest}.tmp.${pid}`, `${dest}.tmp`, join(dirname(dest), `.${basename(dest)}.tmp`), join(dirname(dest), `.${basename(dest)}.XXXXXX`)]) symlinkSync(victim, name);
    }
    writeFileSync(go, "");
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect({ code: await proc.exited, stderr }).toEqual({ code: 0, stderr: "" });
    void stdout;
    expect(readFileSync(victim, "utf8")).toBe("VICTIM\n");
    for (const dest of dests) expect({ dest, written: existsSync(dest) && !lstatSync(dest).isSymbolicLink() }).toEqual({ dest, written: true });
  }, 300_000);

  test("C: a failed preparation says exactly what this run wrote and removed: a rollback that had carried files, and an existing version directory", async () => {
    // (1) rollback: the previous version has no OpenCode files (it was installed without OpenCode), the running one has; the rollback carries them in, then fails
    {
      const { front, m, claudeDir } = await machine();
      await front.plug(bundleWithBinary(1));
      const first = await install(front, m, ["--apply", "--harness", "claude,codex", "--claude-config-dir", claudeDir], INSTALL_SH);
      expect({ code: first.code, stderr: first.stderr }).toEqual({ code: 0, stderr: "" });
      await front.plug(bundleWithBinary(2));
      const second = await install(front, m, ["--apply", "--harness", "claude,codex,opencode", "--claude-config-dir", claudeDir], INSTALL_SH);
      expect({ code: second.code, stderr: second.stderr }).toEqual({ code: 0, stderr: "" });
      const dirs = [join(m.home, ".local"), join(m.home, ".config"), join(m.home, ".codex"), claudeDir];
      const before = state(dirs);
      const rb = await sh([join(m.stateDir, "current", "install.sh"), "--rollback", "--apply"], { ...m.env, HOOK_URL: front.hooksUrl, HOOK_TEST_SEAMS: "1", HOOK_TEST_FAIL_PREPARE: "1" });
      expect(rb.code).not.toBe(0);
      expect(rb.stderr).toContain(`Nothing was changed (what this run had written was removed again: ${join(m.stateDir, "versions", "1", "opencode")})`);
      expect(state(dirs)).toBe(before);
    }
    // (2) the target directory existed before: the same serial with a changed template is synced in place, then the preparation fails
    {
      const { front, m, claudeDir } = await machine();
      await front.plug(bundleWithBinary(1));
      const first = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
      expect({ code: first.code, stderr: first.stderr }).toEqual({ code: 0, stderr: "" });
      const note = "a changed template description";
      await front.plug(bundleWithBinary(1, PLATFORM, [], (dir) => changeBundleFile(dir, "claude-marketplace/.claude-plugin/marketplace.json", `{ "name": "harness-hooks", "owner": { "name": "x" }, "plugins": [{ "name": "harness-hooks", "source": "./harness-hooks", "description": "${note}" }] }\n`)));
      const failed = await sh(installArgs(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH), { ...m.env, HOOK_TEST_SEAMS: "1", HOOK_TEST_FAIL_PREPARE: "1" });
      expect(failed.code).not.toBe(0);
      const version = join(m.stateDir, "versions", "1");
      expect(failed.stderr).toContain(`The directory ${version} existed before; this run had written these files into it, and they stay:`);
      expect(failed.stderr).toContain("claude-template/.claude-plugin/marketplace.json");
      expect(failed.stderr).not.toContain("Nothing was changed");
      // exactly that: the directory was not removed, the written file is there
      expect(readFileSync(join(version, "claude-template", ".claude-plugin", "marketplace.json"), "utf8")).toContain(note);
      expect(readlinkSync(join(m.stateDir, "current"))).toBe("versions/1");
    }
  }, 600_000);

  test("D: Claude counts as wired only when settings.json names our marketplace, not any text with the state path", async () => {
    const { front, m, claudeDir, file } = await machine();
    await front.plug(bundleWithBinary(1));
    const first = await install(front, m, ["--apply", "--harness", "codex", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect({ code: first.code, stderr: first.stderr }).toEqual({ code: 0, stderr: "" });
    // a settings.json that merely mentions the state directory
    writeFileSync(file, `${JSON.stringify({ note: `${m.stateDir}/somewhere` })}\n`, { mode: 0o600 });
    await front.plug(bundleWithBinary(2));
    const run = await install(front, m, ["--apply", "--harness", "codex", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect({ code: run.code, stderr: run.stderr }).toEqual({ code: 0, stderr: "" });
    expect(run.stdout).not.toContain("Claude stays at serial");
  }, 300_000);

  test("FOLLOW-UP-1: Claude wired by hand where the installer does not look (managed settings; a path spelled through a linked home) is carried by a selective run and its start runs only the prebuilt command", async () => {
    for (const spelling of ["first-release path in a managed settings file", "rendered path through a symlinked home"]) {
      const { front, m, claudeDir, file } = await machine();
      await front.plug(bundleWithBinary(1));
      const full = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
      expect({ spelling, code: full.code, stderr: full.stderr }).toEqual({ spelling, code: 0, stderr: "" });
      // the settings the installer wrote leave the places it searches ...
      writeFileSync(file, '{ "theme": "dark" }\n', { mode: 0o600 });
      // ... and Claude is wired where it does not look
      const managed = join(m.home, "etc", "claude-code", "managed-settings.d");
      mkdirSync(managed, { recursive: true });
      const homeLink = join(temp("linked-home"), "home");
      symlinkSync(m.home, homeLink);
      const path = spelling.startsWith("first-release") ? join(m.stateDir, "current", "claude-marketplace") : join(homeLink, ".local", "share", "harness-hooks", "rendered", "claude-marketplace");
      const wiring = { extraKnownMarketplaces: { "harness-hooks": { source: { source: "directory", path } } }, enabledPlugins: { "harness-hooks@harness-hooks": true } };
      writeFileSync(join(managed, "harness-hooks.json"), `${JSON.stringify(wiring)}\n`);
      // the Claude session model reads the settings Claude would merge: the user's file plus the managed one
      const view = temp("claude-view");
      writeFileSync(join(view, "settings.json"), `${JSON.stringify(wiring)}\n`);
      await front.plug(bundleWithBinary(2));
      const run = await install(front, m, ["--apply", "--harness", "codex", "--claude-config-dir", claudeDir], INSTALL_SH);
      expect({ spelling, code: run.code, stderr: run.stderr }).toEqual({ spelling, code: 0, stderr: "" });
      expect(run.stdout).toContain("Claude (not detected as wired) stays at serial 1");
      expect({ spelling, carried: existsSync(join(m.stateDir, "versions", "2", "claude-marketplace", "harness-hooks", "hooks", "hooks.json")) }).toEqual({ spelling, carried: true });
      const start = startClaude(view);
      expect({ spelling, loaded: start.loadedFrom !== undefined, n: start.hooks.length > 0 }).toEqual({ spelling, loaded: true, n: true });
      for (const { event, handler } of start.hooks) {
        const text = [handler.command, ...((handler.args as string[] | undefined) ?? [])].join(" ");
        expect({ spelling, event, prebuilt: handler.type === "command" && text.startsWith(`${m.stateDir}/current/bin/harness-hooks hook `) && !/run-shim|hook-shim/.test(text) }).toEqual({ spelling, event, prebuilt: true });
      }
    }
  }, 600_000);
});
