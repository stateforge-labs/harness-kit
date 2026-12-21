import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { CLAUDE_VERSION, CODEX_VERSION, PLATFORM, bundleWithBinary, changeBundleFile, prepareBinary, setVersion } from "./installer-binary-kit.ts";
import { startClaude } from "./claude-session-kit.ts";
import { installArgs, useTestScope, sharedFixture, INSTALL_SH, cleanupAll, install, makeMachine, sh, startFront, temp, workingUserManager, type Front, type Machine } from "./installer-kit.ts";
import { reapAfterAll } from "../reap-children.ts";
import { released, RESTART_NOTE, withoutNote, listAll, type G12, g12Setup, USER_HOOKS, addUserHooks, expectOnlyPrebuiltCommands, expectStartsRunOnlyPrebuilt, stopOld, oldAgents, releasedGuard } from "./installer-upgrade-kit.ts";

reapAfterAll();

// Upgrade from the installer that is released today (G12: no relay, no units, no --uninstall) to this one, with the G12 login agent running.
afterAll(cleanupAll);
useTestScope();
beforeAll(prepareBinary, 120_000);
beforeAll(releasedGuard);

describe("e2e: upgrade from the released installer, with its login agent running", () => {
  test("the G13 install over a G12 install keeps the login, replaces the agent, re-renders the hooks; --uninstall leaves nothing of either", async () => {
    const { front, m, claudeDir, empty, socket, agent, g12Pid } = await g12Setup();
    addUserHooks(claudeDir);
    startClaude(claudeDir); // a Claude Code session of the released install: it records the marketplace path it loads
    const g12Files = listAll(m);
    expect(g12Files.some((f) => f.includes("/harness-hooks/current/")) || existsSync(join(m.stateDir, "current"))).toBe(true);
    expect(existsSync(join(m.home, ".config", "systemd"))).toBe(false);

    // --- G13: the new installer over it, no login file, the G12 agent still running
    workingUserManager(m);
    await front.plug(bundleWithBinary(2));
    const up = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect({ code: up.code, stderr: withoutNote(up.stderr) }).toEqual({ code: 0, stderr: "" });
    expect(up.stderr).not.toContain(RESTART_NOTE); // a user manager is in use: the socket unit starts the agent for old sessions
    // the old agent is gone (stopped by the install), and its socket is not left behind
    await Promise.race([agent.exited, Bun.sleep(5000)]);
    expect(agent.exitCode).not.toBeNull();
    expect(existsSync(socket)).toBe(false);
    // the login survives: the next hook gets a real answer without a login
    const bin = join(m.stateDir, "current", "bin", "harness-hooks");
    const env = { ...m.env, HOOK_URL: front.hooksUrl };
    const before = front.requests.length;
    const run = async (args: string[], stdin?: string): Promise<{ code: number; out: string }> => {
      // async: the fake identity provider answers from this very process
      const p = Bun.spawn([bin, ...args], { env, stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
      const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
      return { code: await p.exited, out: out + err };
    };
    const hook = await run(["hook", "claude", "SessionStart"], JSON.stringify({ hook_event_name: "SessionStart", session_id: "upgrade-1" }));
    expect(hook.code).toBe(0);
    expect(front.requests.slice(before).some((r) => r.startsWith("POST "))).toBe(true);
    // one agent now: exactly one listener on the socket, the G13 one
    const listeners = Bun.spawnSync(["ss", "-H", "-lxp"]).stdout.toString().split("\n").filter((l) => l.includes(socket));
    expect(listeners).toHaveLength(1);
    expect(listeners[0]).not.toContain(`pid=${g12Pid},`);
    expect((await run(["status"])).out).not.toContain("login needed");
    // a refresh by the installed G13 script keeps working on the same login
    const refreshed = await sh([join(m.stateDir, "current", "install.sh"), "--refresh", "--apply"], { ...m.env, HOOK_URL: front.hooksUrl });
    expect({ code: refreshed.code, stderr: refreshed.stderr }).toEqual({ code: 0, stderr: "" });
    expect(refreshed.stdout).not.toContain("not logged in");
    // re-rendered as G13 chooses: the binary for every event, no G12 shim command left
    const hooks = readFileSync(join(m.stateDir, "rendered", "claude-marketplace", "harness-hooks", "hooks", "hooks.json"), "utf8");
    expect(hooks).not.toContain("run-shim.sh");
    expect(readFileSync(join(m.home, ".codex", "hooks.json"), "utf8")).not.toContain("run-shim.sh");
    expect(readFileSync(join(m.confDir, "client.env"), "utf8")).toContain("HOOK_BIN=");
    // every place a hook can be wired: only the prebuilt command, once per event; the user's own entries stay
    expectOnlyPrebuiltCommands(m, claudeDir, true);
    expectStartsRunOnlyPrebuilt(m, claudeDir);

    // --- --uninstall of G13 removes what both versions wrote
    const gone = await sh([join(m.stateDir, "current", "install.sh"), "--uninstall", "--apply"], m.env);
    expect({ code: gone.code, stderr: gone.stderr }).toEqual({ code: 0, stderr: "" });
    await Bun.sleep(300);
    // known_marketplaces.json is the model of Claude's own file (claude-session-kit.ts), not the installer's
    const left = listAll(m).filter((f) => !empty.includes(f) && !f.endsWith("/plugins/known_marketplaces.json") && !f.includes(".harness-hooks-backup."));
    expect(left).toEqual([]);
    expect(JSON.parse(readFileSync(join(claudeDir, "settings.json"), "utf8"))).toEqual({ theme: "dark", hooks: USER_HOOKS });
  }, 300_000);
});

describe("e2e: upgrade when the released login agent is not running or does not answer", () => {
  test("agent stopped (after a reboot or its idle exit): the installer starts the released agent, reads the token once, stops it again; the login survives", async () => {
    const ctx = await g12Setup();
    const { front, m, claudeDir, socket } = ctx;
    // the check finds a running released agent (it must not pass because it looks at the wrong name)
    expect(oldAgents(m.stateDir)).not.toBe("");
    await stopOld(ctx);
    await front.plug(bundleWithBinary(2));
    const up = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect({ code: up.code, stderr: withoutNote(up.stderr) }).toEqual({ code: 0, stderr: "" });
    expect(oldAgents(m.stateDir)).toBe("");
    expect(existsSync(socket)).toBe(false);
    expect(up.stderr).toContain(RESTART_NOTE); // no user manager on this host
    const bin = join(m.stateDir, "current", "bin", "harness-hooks");
    const p = Bun.spawn([bin, "hook", "claude", "SessionStart"], { env: { ...m.env, HOOK_URL: front.hooksUrl }, stdin: new Blob([JSON.stringify({ hook_event_name: "SessionStart", session_id: "stopped-1" })]), stdout: "pipe", stderr: "pipe" });
    const [out] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    expect(out).toContain("Delegation rules (harness-hooks server)");
    expect(m.authentik.grants("urn:ietf:params:oauth:grant-type:device_code")).toHaveLength(0);
  }, 300_000);

  test("a start lock left by a crashed start (older than 10 s) is taken over, as the released script does", async () => {
    const ctx = await g12Setup();
    const { front, m, claudeDir, socket } = ctx;
    await stopOld(ctx);
    const lock = join(m.runtime, "harness-hooks", "start.lock");
    mkdirSync(lock, { mode: 0o700 });
    Bun.spawnSync(["touch", "-d", "1 minute ago", lock]);
    await front.plug(bundleWithBinary(2));
    const up = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect({ code: up.code, stderr: withoutNote(up.stderr) }).toEqual({ code: 0, stderr: "" });
    expect(oldAgents(m.stateDir)).toBe("");
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(socket)).toBe(false);
  }, 300_000);

  test("another process holds a fresh start lock for a few seconds and lets go: the installer starts the agent then, within its bound", async () => {
    const ctx = await g12Setup();
    const { front, m, claudeDir } = ctx;
    await stopOld(ctx);
    const lock = join(m.runtime, "harness-hooks", "start.lock");
    mkdirSync(lock, { mode: 0o700 });
    await front.plug(bundleWithBinary(2));
    // longer than the installer's first steps, shorter than its 15 s bound
    setTimeout(() => rmSync(lock, { recursive: true, force: true }), 8000);
    const t0 = performance.now();
    const up = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect({ code: up.code, stderr: withoutNote(up.stderr) }).toEqual({ code: 0, stderr: "" });
    expect(performance.now() - t0).toBeLessThan(40_000);
    expect(oldAgents(m.stateDir)).toBe("");
  }, 300_000);

  test("agent that accepts and never answers: the install fails clearly within the bound and writes nothing", async () => {
    const ctx = await g12Setup();
    const { front, m, claudeDir, socket } = ctx;
    await stopOld(ctx);
    const hung = Bun.listen({ unix: socket, socket: { data() {}, open() {} } });
    try {
      await front.plug(bundleWithBinary(2));
      const before = listAll(m).join("\n");
      const t0 = performance.now();
      const up = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
      expect(up.code).toBe(1);
      expect(up.stderr).toContain("gave no token within 15 s");
      expect(performance.now() - t0).toBeLessThan(40_000);
      expect(Bun.spawnSync(["readlink", join(m.stateDir, "current")]).stdout.toString().trim()).toBe("versions/1");
      expect(existsSync(join(m.stateDir, "versions", "2"))).toBe(false);
      expect(existsSync(join(m.home, ".config", "systemd"))).toBe(false);
      expect(listAll(m).filter((f) => !f.endsWith("agent.sock")).join("\n")).toBe(before.split("\n").filter((f) => !f.endsWith("agent.sock")).join("\n"));
    } finally {
      hung.stop(true);
    }
  }, 300_000);

  test("a socket directory that others can enter is not trusted: no token is read from it and nothing is written", async () => {
    const ctx = await g12Setup();
    const { front, m, claudeDir, socket } = ctx;
    await front.plug(bundleWithBinary(2));
    chmodSync(join(m.runtime, "harness-hooks"), 0o750);
    const up = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect(up.code).toBe(1);
    expect(Bun.spawnSync(["readlink", join(m.stateDir, "current")]).stdout.toString().trim()).toBe("versions/1");
    chmodSync(join(m.runtime, "harness-hooks"), 0o700);
    expect(existsSync(socket)).toBe(true);
  }, 300_000);
});

// Day one of G13: the released client refreshes itself first (a SessionStart command hook starts `install.sh --refresh --apply --quiet`
// when refresh.stamp is a day old), so the released script meets a server that serves the G13 manifest and bundle.
describe("e2e: the released client's own daily refresh meets a G13 server", () => {
  /** The SessionStart command of an installed hook file, as the harness would run it. */
  const sessionStartCommand = (file: string, pluginRoot?: string): string => {
    const hooks = JSON.parse(readFileSync(file, "utf8")).hooks.SessionStart[0].hooks[0] as { command: string; args?: string[] };
    const parts = [hooks.command, ...(hooks.args ?? [])].join(" ");
    return pluginRoot === undefined ? parts : parts.replaceAll("${CLAUDE_PLUGIN_ROOT}", pluginRoot);
  };
  const touchAgo = (path: string, ago: string): void => void Bun.spawnSync(["touch", "-d", ago, path]);
  const pgrepRefresh = (): boolean => Bun.spawnSync(["pgrep", "-f", "install.sh --refresh"]).exitCode === 0;

  async function fire(m: Machine, command: string, session: string): Promise<string> {
    const p = Bun.spawn(["sh", "-c", command], { env: { ...m.env }, stdin: new Blob([JSON.stringify({ hook_event_name: "SessionStart", session_id: session })]), stdout: "pipe", stderr: "pipe" });
    const [out] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return out;
  }
  async function refreshDone(): Promise<void> {
    await Bun.sleep(500);
    for (let i = 0; i < 600 && pgrepRefresh(); i++) await Bun.sleep(200);
  }

  const ALL = ["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64"];
  const realBundle = (serial: number) => bundleWithBinary(serial, PLATFORM, ALL.filter((p) => p !== PLATFORM));
  const hash = (file: string): string => createHash("sha256").update(readFileSync(file)).digest("hex");
  /** Every regular file under the home with its content hash; what a refresh must not change once the install has settled. */
  const contents = (m: Machine): string =>
    Bun.spawnSync(["sh", "-c", `cd '${m.home}' && find . -type f ! -path './.bun/*' ! -name 'refresh.*' ! -name last-hook ! -name login-needed ! -name refresh-token -exec sha256sum {} + | sort -k2`]).stdout.toString();
  const answerOf = async (m: Machine, command: string, session: string): Promise<string> => (await fire(m, command, session)).trim();
  /** Claude copies the plugin into its own cache and a session keeps running that copy: the first release's command, on a copy that no refresh touches. */
  const cachedClaudeCommand = (m: Machine, claudeFile: string): string => {
    const copy = join(temp("claude-plugin-cache"), "harness-hooks");
    cpSync(join(m.stateDir, "current", "claude-marketplace", "harness-hooks"), copy, { recursive: true });
    return sessionStartCommand(claudeFile, copy);
  };
  const realAnswer = (out: string): boolean => out.includes("Delegation rules (harness-hooks server)");
  const trigger = async (m: Machine, claudeCmd: string, session: string): Promise<void> => {
    // the way run-shim.sh reads its clock: refresh.stamp (24 h) and refresh.attempt (15 min) are files whose mtime is compared; both made old here
    for (const f of ["refresh.stamp", "refresh.attempt"]) {
      const path = join(m.stateDir, f);
      writeFileSync(path, "", { flag: "a" });
      touchAgo(path, "2 days ago");
    }
    await fire(m, claudeCmd, session);
    await refreshDone();
  };

  test("day one: the released client refreshes against the G13 bundle, lands on a working install, and the next refresh converges to G13 and is then stable", async () => {
    const { front, m, claudeDir, socket, agent, g12Pid } = await g12Setup();
    addUserHooks(claudeDir);
    startClaude(claudeDir); // a session of the released install
    const authentik = m.authentik;
    await front.plug(realBundle(2));
    const claudeFile = join(m.stateDir, "current", "claude-marketplace", "harness-hooks", "hooks", "hooks.json");
    const pluginRoot = join(m.stateDir, "current", "claude-marketplace", "harness-hooks");
    const claudeCmd = sessionStartCommand(claudeFile, pluginRoot);
    const codexFile = join(m.home, ".codex", "hooks.json");
    // sessions that started before the refresh keep the commands they loaded
    const oldCodexCmd = sessionStartCommand(codexFile);
    const cachedCmd = cachedClaudeCommand(m, claudeFile);
    // trigger: the SessionStart command hook the released install wired runs run-shim.sh, which starts `install.sh --refresh --apply --quiet` detached
    const mark = front.requests.length;
    await trigger(m, claudeCmd, "day-one-1");
    const got = front.requests.slice(mark);
    expect(got.some((r) => r.endsWith("/install/manifest.json"))).toBe(true);
    // the released client has no use for the compiled binaries: it must not be sent four of them
    expect(got.filter((r) => /\/install\/bin\/[a-z0-9]+-[a-z0-9]+\//.test(r))).toEqual([]);

    // --- the old refresh landed: a coherent install of the new bundle on the released wiring
    const cur = join(m.stateDir, "current");
    expect(Bun.spawnSync(["readlink", cur]).stdout.toString().trim()).toBe("versions/2");
    expect(readdirSync(join(m.stateDir, "versions")).sort()).toEqual(["1", "2"]);
    const manifest = JSON.parse(readFileSync(join(cur, "manifest.json"), "utf8")) as { serial: number; files: { path: string; sha256: string }[] };
    expect(manifest.serial).toBe(2);
    for (const f of manifest.files) expect({ path: f.path, sha: hash(join(cur, f.path)) }).toEqual({ path: f.path, sha: f.sha256 });
    expect(readFileSync(join(m.confDir, "client.env"), "utf8")).toContain("HOOK_RUNTIME=");
    for (const file of [claudeFile, codexFile]) expect(existsSync(/run-shim\.sh/.test(sessionStartCommand(file, pluginRoot)) ? sessionStartCommand(file, pluginRoot).split(" ")[1]! : "")).toBe(true);
    // the old agent is gone and nothing stale answers; the next hooks start the agent of the new bundle on the same login
    await Promise.race([agent.exited, Bun.sleep(5000)]);
    expect(agent.exitCode).not.toBeNull();
    const posts = (): number => front.requests.filter((r) => r.startsWith("POST ")).length;
    const before = posts();
    expect(realAnswer(await answerOf(m, claudeCmd, "day-one-2"))).toBe(true);
    expect(realAnswer(await answerOf(m, sessionStartCommand(codexFile), "day-one-codex"))).toBe(true);
    expect(posts()).toBe(before + 2);
    expect(Bun.spawnSync(["ss", "-H", "-lxp"]).stdout.toString().split("\n").filter((l) => l.includes(socket))).toHaveLength(1);
    expect(authentik.grants("urn:ietf:params:oauth:grant-type:device_code")).toHaveLength(0);
    expect(existsSync(claudeDir)).toBe(true);

    // --- the next refresh runs the new bundle's own install.sh and converges to G13; Claude and Codex move together
    workingUserManager(m);
    await trigger(m, claudeCmd, "day-one-3");
    expect(readFileSync(join(m.confDir, "client.env"), "utf8")).toContain("HOOK_BIN=");
    const rendered = join(m.stateDir, "rendered");
    const g13Claude = join(rendered, "claude-marketplace", "harness-hooks", "hooks", "hooks.json");
    // Claude's settings moved with Codex: the rendered marketplace, not the first release's one
    const settings = readFileSync(join(claudeDir, "settings.json"), "utf8");
    expect(settings).toContain(join(rendered, "claude-marketplace"));
    expect(settings).not.toContain(join(m.stateDir, "current", "claude-marketplace"));
    expect(readFileSync(g13Claude, "utf8")).not.toContain("run-shim.sh");
    expect(readFileSync(codexFile, "utf8")).not.toContain("run-shim.sh");
    expect(readFileSync(codexFile, "utf8")).toBe(readFileSync(join(rendered, "codex-hooks.json"), "utf8"));
    // every place a hook can be wired: only the prebuilt command, once per event and harness; the user's own entries stay
    expectOnlyPrebuiltCommands(m, claudeDir, true);
    expectStartsRunOnlyPrebuilt(m, claudeDir);
    expect(realAnswer(await answerOf(m, sessionStartCommand(g13Claude, join(rendered, "claude-marketplace", "harness-hooks")), "day-one-4"))).toBe(true);
    expect(realAnswer(await answerOf(m, sessionStartCommand(codexFile), "day-one-codex-2"))).toBe(true);
    expect(authentik.grants("urn:ietf:params:oauth:grant-type:device_code")).toHaveLength(0);
    // the day-one sessions still hold the first release's commands (Claude's cached plugin copy, Codex's file read at start): they keep answering
    expect(readFileSync(join(m.confDir, "client.env"), "utf8")).toMatch(/^HOOK_RUNTIME=\//m);
    expect(realAnswer(await answerOf(m, cachedCmd, "day-one-cached-claude"))).toBe(true);
    expect(realAnswer(await answerOf(m, oldCodexCmd, "day-one-cached-codex"))).toBe(true);

    // --- stable: a third refresh changes nothing
    const settled = contents(m);
    await trigger(m, sessionStartCommand(g13Claude, join(rendered, "claude-marketplace", "harness-hooks")), "day-one-5");
    expect(contents(m)).toBe(settled);
    expect(readFileSync(join(m.confDir, "client.env"), "utf8")).toMatch(/^HOOK_RUNTIME=\//m);
    expect(realAnswer(await answerOf(m, cachedCmd, "day-one-cached-claude-2"))).toBe(true);
    expect(realAnswer(await answerOf(m, oldCodexCmd, "day-one-cached-codex-2"))).toBe(true);
    const stable = await sh([join(m.stateDir, "current", "install.sh"), "--check"], { ...m.env, HOOK_URL: front.hooksUrl });
    expect({ code: stable.code, out: stable.stdout, err: stable.stderr }).toEqual({ code: 0, out: expect.any(String), err: expect.any(String) });
  }, 400_000);

  test("day one, a closed client: after the G13 refresh and the one after it, the first release's cached commands still deny with a dead server and with no runtime; --uninstall removes the line", async () => {
    const { front, m, claudeDir } = await g12Setup();
    startClaude(claudeDir); // a session of the released install
    appendFileSync(join(m.confDir, "client.env"), "HOOK_SHIM_FAIL=closed\n");
    await front.plug(realBundle(2));
    const claudeFile = join(m.stateDir, "current", "claude-marketplace", "harness-hooks", "hooks", "hooks.json");
    const pluginRoot = join(m.stateDir, "current", "claude-marketplace", "harness-hooks");
    const claudeCmd = sessionStartCommand(claudeFile, pluginRoot);
    const oldCodexCmd = sessionStartCommand(join(m.home, ".codex", "hooks.json"));
    const cachedCmd = cachedClaudeCommand(m, claudeFile);
    workingUserManager(m);
    await trigger(m, claudeCmd, "closed-1"); // the first release's refresh: the shim install of the new bundle
    await trigger(m, claudeCmd, "closed-2"); // the next one: G13's own install.sh
    expect(readFileSync(join(m.confDir, "client.env"), "utf8")).toContain("HOOK_BIN=");
    // a closed client never gets a session without hooks: the first start (old registered path) and the next ones run the prebuilt command
    expectStartsRunOnlyPrebuilt(m, claudeDir);
    const tool = JSON.stringify({ hook_event_name: "PreToolUse", session_id: "closed-3", tool_name: "Bash", tool_input: { command: "ls" } });
    const DEAD = { ...m.env, HOOK_URL: "http://127.0.0.1:9" };
    const run = async (cmd: string, env: Record<string, string>): Promise<string> => {
      const p = Bun.spawn(["sh", "-c", cmd.replace("SessionStart", "PreToolUse")], { env, stdin: new Blob([tool]), stdout: "pipe", stderr: "pipe" });
      const [out] = await Promise.all([new Response(p.stdout).text(), p.exited]);
      return out.trim();
    };
    // the agent is up (the user manager's socket unit starts it on a real machine; the first release's shim cannot start the binary itself)
    expect(realAnswer(await answerOf(m, oldCodexCmd, "closed-warm"))).toBe(true);
    for (const cmd of [cachedCmd, oldCodexCmd]) {
      // the first release's own shim reads HOOK_SHIM_FAIL from the environment only (client.env is read by this release's code)
      expect(await run(cmd, cmd === cachedCmd ? { ...DEAD, HOOK_SHIM_FAIL: "closed" } : DEAD)).toContain('"permissionDecision":"deny"');
      expect(realAnswer(await answerOf(m, cmd, "closed-live"))).toBe(true);
    }
    // the G13 run-shim.sh also closes against a transient open in the environment
    expect(await run(oldCodexCmd, { ...DEAD, HOOK_SHIM_FAIL: "open" })).toContain('"permissionDecision":"deny"');
    // the runtime is gone (a deleted node, a client.env without the line): the G13 run-shim.sh still denies
    const envFile = join(m.confDir, "client.env");
    writeFileSync(envFile, readFileSync(envFile, "utf8").split("\n").filter((l) => !l.startsWith("HOOK_RUNTIME=")).join("\n"), { mode: 0o600 });
    expect(await run(oldCodexCmd, DEAD)).toContain('"permissionDecision":"deny"');
    // --uninstall ends it: no client.env, no state, so the runtime line goes with the shim
    const gone = await sh([join(m.stateDir, "current", "install.sh"), "--uninstall", "--apply"], m.env);
    expect(gone.code).toBe(0);
    expect(existsSync(envFile)).toBe(false);
  }, 400_000);

  test("day one, Claude wired by hand (no config directory on record): the refresh leaves it on the first release's path and says so, naming the command; --check shows the note", async () => {
    const { front, m } = await g12Setup();
    await front.plug(realBundle(2));
    const claudeFile = join(m.stateDir, "current", "claude-marketplace", "harness-hooks", "hooks", "hooks.json");
    const claudeCmd = sessionStartCommand(claudeFile, join(m.stateDir, "current", "claude-marketplace", "harness-hooks"));
    // the first release recorded the directory only when it wired Claude itself: by hand there is none
    const recorded = join(m.stateDir, "claude-config-dir");
    if (existsSync(recorded)) writeFileSync(recorded, "");
    workingUserManager(m);
    await trigger(m, claudeCmd, "hand-1");
    await trigger(m, claudeCmd, "hand-2");
    const notice = readFileSync(join(m.stateDir, "claude-notice"), "utf8");
    expect(notice).toContain("install.sh --apply --claude-config-dir");
    const check = await sh([join(m.stateDir, "current", "install.sh"), "--check"], { ...m.env, HOOK_URL: front.hooksUrl });
    expect(check.stdout).toContain("NOTE: Claude Code still uses the first release's marketplace path");
  }, 400_000);

  test("day one with the released agent stopped: the released script starts its own agent, refreshes, and leaves no old agent running", async () => {
    const ctx = await g12Setup();
    const { front, m } = ctx;
    await stopOld(ctx);
    await front.plug(realBundle(2));
    const claudeFile = join(m.stateDir, "current", "claude-marketplace", "harness-hooks", "hooks", "hooks.json");
    const pluginRoot = join(m.stateDir, "current", "claude-marketplace", "harness-hooks");
    const claudeCmd = sessionStartCommand(claudeFile, pluginRoot);
    await trigger(m, claudeCmd, "stopped-day-one");
    expect(Bun.spawnSync(["readlink", join(m.stateDir, "current")]).stdout.toString().trim()).toBe("versions/2");
    expect(oldAgents(m.stateDir)).toBe("");
    expect(realAnswer(await answerOf(m, claudeCmd, "stopped-day-two"))).toBe(true);
    expect(realAnswer(await answerOf(m, sessionStartCommand(join(m.home, ".codex", "hooks.json")), "stopped-codex"))).toBe(true);
    expect(m.authentik.grants("urn:ietf:params:oauth:grant-type:device_code")).toHaveLength(0);
  }, 300_000);

  test("a released client that never refreshes keeps working against the G13 server: its hooks get real answers and its check passes", async () => {
    const { front, m } = await g12Setup();
    await front.plug(realBundle(2));
    for (const f of ["refresh.stamp", "refresh.attempt"]) writeFileSync(join(m.stateDir, f), "");
    const claudeFile = join(m.stateDir, "current", "claude-marketplace", "harness-hooks", "hooks", "hooks.json");
    const pluginRoot = join(m.stateDir, "current", "claude-marketplace", "harness-hooks");
    const before = front.requests.filter((r) => r.startsWith("POST ")).length;
    expect(realAnswer(await answerOf(m, sessionStartCommand(claudeFile, pluginRoot), "never-1"))).toBe(true);
    expect(realAnswer(await answerOf(m, sessionStartCommand(join(m.home, ".codex", "hooks.json")), "never-codex"))).toBe(true);
    // a tool hook goes through the same shim and reaches the server
    const tool = Bun.spawn(["sh", "-c", `sh ${pluginRoot}/shim/run-shim.sh claude PreToolUse`], { env: m.env, stdin: new Blob([JSON.stringify({ hook_event_name: "PreToolUse", session_id: "never-2", tool_name: "Bash", tool_input: { command: "ls" } })]), stdout: "pipe", stderr: "pipe" });
    await Promise.all([new Response(tool.stdout).text(), tool.exited]);
    expect(front.requests.filter((r) => r.startsWith("POST ")).length).toBe(before + 3);
    // its own script's check: manifest and every file, with the hashes the manifest names
    const check = await sh([join(m.stateDir, "current", "install.sh"), "--check"], m.env);
    expect(check.code).toBe(0);
    // nothing was refreshed behind its back
    expect(Bun.spawnSync(["readlink", join(m.stateDir, "current")]).stdout.toString().trim()).toBe("versions/1");
  }, 300_000);
});

describe("e2e: the template copy and the old registered path", () => {
  const read = (path: string): string => readFileSync(path, "utf8");
  const hooksOf = (dir: string): string => join(dir, "harness-hooks", "hooks", "hooks.json");
  async function g13(upTo: number) {
    const front = await startFront();
    const m = makeMachine(["claude", "codex"]);
    setVersion(m, "claude", CLAUDE_VERSION);
    setVersion(m, "codex", CODEX_VERSION);
    workingUserManager(m);
    const claudeDir = join(m.home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, "settings.json"), '{ "theme": "dark" }\n');
    for (let serial = 1; serial <= upTo; serial++) {
      await front.plug(bundleWithBinary(serial));
      const up = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
      expect({ code: up.code, stderr: up.stderr }).toEqual({ code: 0, stderr: "" });
    }
    return { front, m, claudeDir, old: join(m.stateDir, "current", "claude-marketplace"), rendered: join(m.stateDir, "rendered", "claude-marketplace") };
  }

  test("(1) the same serial with a changed template (sync_tree): claude-template follows the new template, the two served files stay the rendered hooks", async () => {
    const { front, m, claudeDir, old, rendered } = await g13(1);
    const note = "a changed template description";
    await front.plug(bundleWithBinary(1, PLATFORM, [], (dir) => changeBundleFile(dir, "claude-marketplace/.claude-plugin/marketplace.json", `{ "name": "harness-hooks", "owner": { "name": "x" }, "plugins": [{ "name": "harness-hooks", "source": "./harness-hooks", "description": "${note}" }] }\n`)));
    const up = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect({ code: up.code, stderr: up.stderr }).toEqual({ code: 0, stderr: "" });
    const version = join(m.stateDir, "versions", "1");
    expect(read(join(version, "claude-template", ".claude-plugin", "marketplace.json"))).toContain(note);
    expect(read(join(old, ".claude-plugin", "marketplace.json"))).toContain(note);
    expect(read(hooksOf(old))).toBe(read(hooksOf(rendered)));
    expect(read(hooksOf(old))).not.toMatch(/run-shim|hook-shim/);
    expect(read(hooksOf(join(version, "claude-template")))).toMatch(/run-shim/);
    expect(existsSync(join(version, "claude-template.new." + "0"))).toBe(false);
  }, 300_000);

  test("(2) --rollback lands on a directory with claude-template and on one without: the old path serves the rendered hooks, the template stays pristine", async () => {
    for (const keepTemplate of [true, false]) {
      const { front, m, old, rendered } = await g13(2);
      const prev = join(m.stateDir, "versions", "1");
      if (!keepTemplate) {
        for (const file of [join("hooks", "hooks.json"), join(".claude-plugin", "plugin.json")]) writeFileSync(join(prev, "claude-marketplace", "harness-hooks", file), read(join(prev, "claude-template", "harness-hooks", file)));
        rmSync(join(prev, "claude-template"), { recursive: true });
      }
      const back = await sh([join(m.stateDir, "current", "install.sh"), "--rollback", "--apply"], { ...m.env, HOOK_URL: front.hooksUrl });
      expect({ keepTemplate, code: back.code, stderr: back.stderr }).toEqual({ keepTemplate, code: 0, stderr: "" });
      expect(readlinkSync(join(m.stateDir, "current"))).toBe("versions/1");
      expect(read(hooksOf(old))).toBe(read(hooksOf(rendered)));
      expect(read(hooksOf(old))).not.toMatch(/run-shim|hook-shim/);
      expect(read(hooksOf(join(prev, "claude-template")))).toMatch(/run-shim/);
    }
  }, 300_000);

  test("(3) --check fails, with the fix command, when the old path's hooks.json differs from the rendered one", async () => {
    const { m, old, claudeDir } = await g13(1);
    const good = await sh([join(m.stateDir, "current", "install.sh"), "--check", "--claude-config-dir", claudeDir], m.env);
    expect(good.stdout).toContain("ok: the first release's marketplace path serves the rendered hooks");
    writeFileSync(hooksOf(old), read(hooksOf(join(m.stateDir, "current", "claude-template"))));
    const bad = await sh([join(m.stateDir, "current", "install.sh"), "--check", "--claude-config-dir", claudeDir], m.env);
    expect(bad.code).not.toBe(0);
    expect(bad.stdout).toContain(`FAIL: claude: ${m.stateDir}/current/claude-marketplace has hooks that differ from the rendered ones (run: sh ${m.stateDir}/current/install.sh --refresh --apply)`);
  }, 300_000);

  test("(4) after a G13 to G13 upgrade the old path serves the new rendered hooks and plugin.json, and the new directory keeps its pristine template", async () => {
    const { m, old, rendered } = await g13(2);
    expect(read(hooksOf(old))).toBe(read(hooksOf(rendered)));
    expect(read(join(old, "harness-hooks", ".claude-plugin", "plugin.json"))).toBe(read(join(rendered, "harness-hooks", ".claude-plugin", "plugin.json")));
    expect(read(hooksOf(old))).not.toMatch(/run-shim|hook-shim/);
    expect(read(hooksOf(join(m.stateDir, "versions", "2", "claude-template")))).toMatch(/run-shim/);
  }, 300_000);

  test("m-3: a removed URL with ~ is printed as it is (the URL check of install.sh refuses *, so ~ is the character the old tr trick corrupted)", async () => {
    const front = await startFront();
    const m = makeMachine(["claude", "codex"]);
    setVersion(m, "claude", CLAUDE_VERSION);
    setVersion(m, "codex", CODEX_VERSION);
    await front.plug(bundleWithBinary(1));
    workingUserManager(m);
    const claudeDir = join(m.home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    // the install URL is the one with the odd segment: an old entry to it is the old form
    const url = `${front.hooksUrl}/~a~b`;
    writeFileSync(join(claudeDir, "settings.json"), `${JSON.stringify({ hooks: { SubagentStart: [{ hooks: [{ type: "http", url: `${url}/hook`, timeout: 10 }] }] } })}\n`);
    // names that an unquoted `*` would expand to, in the directory the script runs in
    const cwd = temp("m3-cwd");
    writeFileSync(join(cwd, "http:"), "");
    const args = installArgs(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH).map((a) => (a === front.hooksUrl ? url : a));
    const proc = Bun.spawn(["sh", ...args], { env: m.env, cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect({ code: await proc.exited, stderr }).toEqual({ code: 0, stderr: "" });
    expect(stdout).toContain(`removed the old http hook (SubagentStart ${url}/hook => replaced by the prebuilt command)`);
  }, 300_000);

  test("m-4: the settings rewrite keeps the key order and the event lists that were already empty", async () => {
    const front = await startFront();
    const m = makeMachine(["claude", "codex"]);
    setVersion(m, "claude", CLAUDE_VERSION);
    setVersion(m, "codex", CODEX_VERSION);
    await front.plug(bundleWithBinary(1));
    workingUserManager(m);
    const claudeDir = join(m.home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    const file = join(claudeDir, "settings.json");
    const entry = { type: "http", url: `${front.hooksUrl}/hook`, timeout: 10 };
    writeFileSync(file, `${JSON.stringify({ alpha: 1, hooks: { Empty: [], SubagentStart: [{ hooks: [entry] }] }, zeta: 2 }, null, 2)}\n`);
    const up = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect(up.code).toBe(0);
    const after = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    // alpha, hooks, zeta keep their order (the merge adds its own keys after them)
    expect(Object.keys(after).filter((k) => ["alpha", "hooks", "zeta"].includes(k))).toEqual(["alpha", "hooks", "zeta"]);
    expect(after.hooks).toEqual({ Empty: [] });
  }, 300_000);

  test("m-2: the Claude start model refuses a start with the plugin not enabled (not measured) instead of loading hooks", () => {
    const dir = temp("m2-claude");
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ enabledPlugins: { "harness-hooks@harness-hooks": false }, extraKnownMarketplaces: { "harness-hooks": { source: { source: "directory", path: join(dir, "x") } } } }));
    mkdirSync(join(dir, "plugins"), { recursive: true });
    writeFileSync(join(dir, "plugins", "known_marketplaces.json"), JSON.stringify({ "harness-hooks": { installLocation: join(dir, "x") } }));
    expect(() => startClaude(dir)).toThrow(/unmeasured/);
  });
});

describe("e2e: a refresh that began before an --uninstall writes nothing after it", () => {
  const bundles = new Map<number, string>();
  const bundleOf = (serial: number): string => {
    let dir = bundles.get(serial);
    if (dir === undefined) bundles.set(serial, (dir = sharedFixture(() => bundleWithBinary(serial))));
    return dir;
  };
  /** A machine with serial 1 installed (all three harnesses wired); `listed` is what a clean machine holds. */
  async function installed() {
    const front = await startFront();
    const m = makeMachine(["claude", "codex", "opencode"]);
    setVersion(m, "claude", CLAUDE_VERSION);
    setVersion(m, "codex", CODEX_VERSION);
    workingUserManager(m);
    const claudeDir = join(m.home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, "settings.json"), '{ "theme": "dark" }\n');
    const clean = listAll(m);
    await front.plug(bundleOf(1));
    const first = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect({ code: first.code, stderr: first.stderr }).toEqual({ code: 0, stderr: "" });
    return { front, m, claudeDir, clean };
  }
  const waitFor = async (path: string, what: string): Promise<void> => {
    for (let i = 0; i < 600 && !existsSync(path); i++) await Bun.sleep(100);
    if (!existsSync(path)) throw new Error(`${what}: not reached within 60 s`);
  };
  /** A refresh that stops at `point` (the seam of install.sh) until `<file>.go` exists. */
  function pausedRefresh(m: Machine, front: Front, point: string) {
    const file = join(temp("refresh-pause"), "p");
    const proc = Bun.spawn(["sh", join(m.stateDir, "current", "install.sh"), "--refresh", "--apply"], {
      env: { ...m.env, HOOK_URL: front.hooksUrl, HOOK_TEST_SEAMS: "1", HOOK_TEST_REFRESH_PAUSE: `${point}:${file}` },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const done = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).then(([stdout, stderr, code]) => ({ stdout, stderr, code }));
    return { reached: () => waitFor(`${file}.reached`, `the refresh at ${point}`), release: () => writeFileSync(`${file}.go`, ""), done };
  }
  const uninstall = (m: Machine) => sh([join(m.stateDir, "current", "install.sh"), "--uninstall", "--apply"], m.env);
  /** Nothing of the install is left: no state (so no stamp), no wiring; the user's own settings are as they were. */
  function expectNothingLeft(m: Machine, clean: string[], claudeDir: string): void {
    const left = listAll(m).filter((f) => !clean.includes(f) && !f.endsWith("/plugins/known_marketplaces.json") && !f.includes(".harness-hooks-backup."));
    expect(left).toEqual([]);
    expect(existsSync(m.stateDir)).toBe(false);
    expect(existsSync(join(m.home, ".codex", "hooks.json"))).toBe(false);
    expect(JSON.parse(readFileSync(join(claudeDir, "settings.json"), "utf8"))).toEqual({ theme: "dark" });
  }

  test("(1) an --uninstall that meets a refresh holding the lock waits for it; nothing is left, and the refresh did not write into the removed install", async () => {
    const { front, m, claudeDir, clean } = await installed();
    await front.plug(bundleOf(2));
    const refresh = pausedRefresh(m, front, "holding-lock");
    await refresh.reached();
    const gone = uninstall(m);
    await Bun.sleep(2500);
    // still waiting: the install is as it was, the refresh holds the lock
    expect(existsSync(join(m.stateDir, "current"))).toBe(true);
    expect(existsSync(join(m.stateDir, "lock"))).toBe(true);
    refresh.release();
    const [r, u] = [await refresh.done, await gone];
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect({ code: u.code, stderr: u.stderr }).toEqual({ code: 0, stderr: "" });
    await Bun.sleep(300);
    expectNothingLeft(m, clean, claudeDir);
  }, 300_000);

  test("(1) an --uninstall that cannot get the lock stops and says that nothing was removed", async () => {
    const { m } = await installed();
    // a lock held by a live process (this test's own pid) for as long as the uninstall waits
    mkdirSync(join(m.stateDir, "lock"));
    writeFileSync(join(m.stateDir, "lock", "pid"), `${process.pid}\n`);
    const run = Bun.spawnSync(["sh", join(m.stateDir, "current", "install.sh"), "--uninstall", "--apply"], { env: { ...m.env, HOOK_TEST_SEAMS: "1", HOOK_TEST_LOCK_WAIT_STEPS: "10" }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 120_000 });
    expect(run.exitCode).not.toBe(0);
    expect(run.stderr.toString()).toContain("Nothing was removed.");
    expect(existsSync(join(m.stateDir, "current"))).toBe(true);
    expect(existsSync(join(m.home, ".codex", "hooks.json"))).toBe(true);
    rmSync(join(m.stateDir, "lock"), { recursive: true, force: true });
  }, 300_000);

  for (const changed of [true, false]) {
    test(`(2) a refresh paused before the lock while an --uninstall removes everything writes nothing when it goes on (${changed ? "a new serial to install" : "the version unchanged"})`, async () => {
      const { front, m, claudeDir, clean } = await installed();
      if (changed) await front.plug(bundleOf(2));
      const refresh = pausedRefresh(m, front, "before-lock");
      await refresh.reached();
      const u = await uninstall(m);
      expect({ code: u.code, stderr: u.stderr }).toEqual({ code: 0, stderr: "" });
      expect(existsSync(m.stateDir)).toBe(false);
      refresh.release();
      const r = await refresh.done;
      expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
      expect(r.stdout).toContain("nothing is installed");
      await Bun.sleep(300);
      expectNothingLeft(m, clean, claudeDir);
    }, 300_000);
  }

  test("(3) a refresh that finds the install gone but its directory still there leaves no refresh.stamp", async () => {
    const { front, m } = await installed();
    const refresh = pausedRefresh(m, front, "before-lock");
    await refresh.reached();
    // the install is gone, a directory of the state is not (a leftover): the stamp of a daily refresh must not appear in it
    rmSync(join(m.stateDir, "current"), { force: true });
    rmSync(join(m.stateDir, "previous"), { force: true });
    refresh.release();
    const r = await refresh.done;
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(existsSync(join(m.stateDir, "refresh.stamp"))).toBe(false);
    expect(existsSync(join(m.stateDir, "current"))).toBe(false);
  }, 300_000);

  test("(e) --uninstall renames the state directory away before it removes it: a refresh started during the removal finds no install and writes nothing", async () => {
    const { front, m, claudeDir, clean } = await installed();
    await front.plug(bundleOf(2));
    // a refresh that began before the removal (it waits before the lock) ...
    const refresh = pausedRefresh(m, front, "before-lock");
    await refresh.reached();
    // ... and an uninstall that is stopped right after the rename, before it deletes anything
    const file = join(temp("uninstall-pause"), "p");
    const gone = Bun.spawn(["sh", join(m.stateDir, "current", "install.sh"), "--uninstall", "--apply"], {
      env: { ...m.env, HOOK_TEST_SEAMS: "1", HOOK_TEST_UNINSTALL_PAUSE: file }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const goneDone = Promise.all([new Response(gone.stdout).text(), new Response(gone.stderr).text(), gone.exited]).then(([stdout, stderr, code]) => ({ stdout, stderr, code }));
    await waitFor(`${file}.reached`, "the uninstall after the rename");
    // the removal is under way: the install is already not at its name
    expect(existsSync(m.stateDir)).toBe(false);
    refresh.release();
    const r = await refresh.done;
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    // it found no install (it did not meet the uninstall's lock inside the tree that is being removed) and wrote nothing
    expect(r.stdout).toContain("nothing is installed");
    expect(existsSync(m.stateDir)).toBe(false);
    writeFileSync(`${file}.go`, "");
    const u = await goneDone;
    expect({ code: u.code, stderr: u.stderr }).toEqual({ code: 0, stderr: "" });
    await Bun.sleep(300);
    expectNothingLeft(m, clean, claudeDir);
  }, 300_000);
});
