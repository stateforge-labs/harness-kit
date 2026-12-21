import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { CLAUDE_VERSION, CODEX_VERSION, PLATFORM, bundleWithBinary, changeBundleFile, prepareBinary, setVersion } from "./installer-binary-kit.ts";
import { startClaude } from "./claude-session-kit.ts";
import { installArgs, useTestScope, sharedFixture, stopAgent, stopProcessesUnder, processesUnder } from "./installer-kit.ts";
import { INSTALL_SH, cleanupAll, install, makeMachine, sh, startFront, temp, workingUserManager, type Front, type Machine } from "./installer-kit.ts";
import { reapAfterAll } from "../reap-children.ts";

reapAfterAll();

// Upgrade from the installer that is released today (G12: no relay, no units, no --uninstall) to this one, with the G12 login agent running.

afterAll(cleanupAll);
useTestScope();
beforeAll(prepareBinary, 120_000);

const RELEASED = "e2aa051";
const RELEASED_FULL = "e2aa051e6deb5daaa8ffebabe6721c4cc1575e20";
const REPO = join(import.meta.dir, "..", "..", "..", "..");
// A missing git (ENOENT only) counts as no released commit (the test listing runs where none is installed); Bun.spawnSync throws on it, and any other error is thrown on.
const released = (() => {
  try {
    return Bun.spawnSync(["git", "-C", REPO, "cat-file", "-e", `${RELEASED}^{commit}`]).exitCode === 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
})();
// The tests below need the released commit and `ss`; a missing one is a failure (a skipped upgrade test would report green).
beforeAll(() => {
  if (!released) throw new Error(`the commit ${RELEASED} (the released installer) is not in this clone: fetch it (git fetch --depth=1 origin ${RELEASED_FULL}); this test must not be skipped`);
  for (const tool of ["ss", "pgrep"]) if (Bun.which(tool) === null) throw new Error(`${tool} is needed by the upgrade tests and is not on PATH (CI installs iproute2 and procps)`);
});

/** Printed when a first-release install is upgraded on a host without a systemd user manager. */
const RESTART_NOTE = "restart open Claude and Codex sessions: sessions opened before this upgrade cannot restart the login agent on a host without a systemd user manager";
const withoutNote = (stderr: string): string => stderr.split("\n").filter((l) => !l.includes(RESTART_NOTE)).join("\n");

const NOT_A_STUB = "a".repeat(40);

/** The released tree, exported from git, with the workspace links the build needs; builds its bundle and returns it with its install.sh. */
function releasedBuild(): { bundle: string; script: string } {
  const tree = temp("released-tree");
  const run = (cmd: string, cwd?: string) => {
    const r = Bun.spawnSync(["sh", "-c", cmd], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, BUN_OPTIONS: "--conditions=stateforge-source", SOURCE_DATE_EPOCH: String(Math.floor(Date.now() / 1000)) } });
    if (r.exitCode !== 0) throw new Error(`${cmd}: ${r.stderr.toString()}`);
  };
  run(`git -C '${REPO}' archive ${RELEASED} | tar -x -C '${tree}'`);
  // third-party packages come from this checkout; the workspace package links point inside the exported tree
  symlinkSync(join(REPO, "node_modules"), join(tree, "node_modules"));
  for (const pkg of ["hooks", "hooks-server", "adapters"]) {
    const dir = join(tree, "packages", pkg, "node_modules");
    mkdirSync(join(dir, "@stateforge-labs"), { recursive: true });
    const zod = join(REPO, "packages", pkg, "node_modules", "zod");
    if (existsSync(zod)) symlinkSync(zod, join(dir, "zod"));
  }
  symlinkSync("../../../hooks", join(tree, "packages", "hooks-server", "node_modules", "@stateforge-labs", "harness-hooks"));
  symlinkSync("../../../adapters", join(tree, "packages", "hooks-server", "node_modules", "@stateforge-labs", "adapters"));
  const bundle = join(temp("released-bundle"), "out");
  run(`bun packages/hooks-server/scripts/build-install.ts --out '${bundle}' --serial 1 --commit ${NOT_A_STUB}`, tree);
  return { bundle, script: join(tree, "packages", "hooks-server", "install", "install.sh") };
}

const ask = (socket: string, request: Record<string, unknown>): Promise<Record<string, unknown> | undefined> =>
  new Promise((resolve) => {
    let text = "";
    const timer = setTimeout(() => resolve(undefined), 5000);
    const c = createConnection(socket, () => c.write(`${JSON.stringify(request)}\n`));
    c.on("data", (d) => (text += d.toString()));
    c.on("close", () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(text.split("\n")[0]!) as Record<string, unknown>);
      } catch {
        resolve(undefined);
      }
    });
    c.on("error", () => (clearTimeout(timer), resolve(undefined)));
  });

/** Every file, link and socket under the machine's home and runtime dir (bun's own download cache aside: the released agent runs on bun). */
const listAll = (m: Machine): string[] => {
  const out: string[] = [];
  const walk = (root: string, dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (lstatSync(path).isDirectory()) walk(root, path);
      else if (!path.slice(root.length).startsWith("/.bun/")) out.push(path.slice(root.length));
    }
  };
  for (const root of [m.home, m.runtime]) walk(root, root);
  return out.sort();
};

interface G12 {
  front: Front;
  m: Machine;
  claudeDir: string;
  empty: string[];
  old: { bundle: string; script: string };
  socket: string;
  agent: ReturnType<typeof Bun.spawn>;
  g12Pid: number;
}

/** The released installer, a login and its running agent. */
async function g12Setup(): Promise<G12> {
    const front = await startFront();
    const m = makeMachine(["claude", "codex", "opencode"]);
    setVersion(m, "claude", CLAUDE_VERSION);
    setVersion(m, "codex", CODEX_VERSION);
    const claudeDir = join(m.home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, "settings.json"), '{ "theme": "dark" }\n');
    const empty = listAll(m);

    // --- G12: the released installer, a login, the running G12 agent
    const old = releasedBuild();
    await front.plug(old.bundle);
    const first = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], old.script);
    expect({ code: first.code, stderr: first.stderr }).toEqual({ code: 0, stderr: "" });
    const socket = join(m.runtime, "harness-hooks", "agent.sock");
    const agent = Bun.spawn(["sh", join(m.stateDir, "current", "bin", "harness-hooks"), "agent"], { env: { ...m.env, HOOK_CLIENT_ENV: join(m.confDir, "client.env") }, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const g12 = await (async () => {
      for (let i = 0; i < 100; i++) {
        const st = await ask(socket, { op: "status" });
        if (st?.ok === true) return st;
        await Bun.sleep(100);
      }
      return undefined;
    })();
    expect(g12?.ok).toBe(true);
    const g12Pid = agent.pid;
    expect(existsSync(`/proc/${g12Pid}`)).toBe(true);
  return { front, m, claudeDir, empty, old, socket, agent, g12Pid };
}


const ENG_EVENTS = ["PostToolUse", "PreToolUse", "SessionStart", "SubagentStart", "SubagentStop"];
/** A hook the user wired themself in Claude's settings.json: it is not ours and must survive every upgrade. */
const USER_HOOKS = { Notification: [{ hooks: [{ type: "command", command: "/usr/bin/true user-own-notification" }] }], PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/usr/bin/true user-own-pretool" }] }] };

/** Adds the user's own hook to Claude's settings.json (the released install wrote the marketplace keys; they are kept). */
function addUserHooks(claudeDir: string): void {
  const file = join(claudeDir, "settings.json");
  const doc = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  writeFileSync(file, `${JSON.stringify({ ...doc, hooks: USER_HOOKS }, null, 2)}\n`);
}

type Handler = Record<string, unknown>;
interface Wired {
  claude: { place: string; event: string; handler: Handler }[];
  codex: { place: string; event: string; handler: Handler }[];
  marketplaces: string[];
  /** Keys of enabledPlugins that are on and name our plugin, whatever the marketplace. */
  enabledOfOurs: string[];
  userEntries: string[];
}

/** Ours: the prebuilt command, the shim, or an `http` hook to <url>/hook or <url>/hook/<harness> (what the checkout installer's old claude target printed). */
const OLD_HTTP_URL = /\/hook(\/[a-z0-9-]+)?\/?$/;
const isOurs = (handler: Handler): boolean => /harness-hooks|run-shim|hook-shim/.test(JSON.stringify(handler)) || (handler.type === "http" && typeof handler.url === "string" && OLD_HTTP_URL.test(handler.url));
const eventsOf = (doc: unknown): [string, Handler[]][] =>
  Object.entries(((doc as { hooks?: Record<string, { hooks?: Handler[] }[]> }).hooks ?? {})).map(([event, groups]) => [event, groups.flatMap((g) => g.hooks ?? [])]);

/** Every place a Claude or Codex hook of ours can be wired after an upgrade: the plugins Claude's settings.json enables (each marketplace path it names), a `hooks` block there, and Codex's hooks.json. */
function wiredHooks(m: Machine, claudeDir: string): Wired {
  const out: Wired = { claude: [], codex: [], marketplaces: [], userEntries: [], enabledOfOurs: [] };
  const settings = JSON.parse(readFileSync(join(claudeDir, "settings.json"), "utf8")) as { extraKnownMarketplaces?: Record<string, { source?: { path?: string } }>; enabledPlugins?: Record<string, unknown>; hooks?: unknown };
  for (const [key, on] of Object.entries(settings.enabledPlugins ?? {})) {
    if (on !== true) continue;
    const [plugin, market] = key.split("@") as [string, string];
    // by name, whatever marketplace it names (a plugin whose marketplace is not registered in settings.json is still enabled)
    if (plugin === "harness-hooks") out.enabledOfOurs.push(key);
    const path = settings.extraKnownMarketplaces?.[market]?.source?.path;
    if (path === undefined) continue;
    out.marketplaces.push(path);
    const file = join(path, plugin, "hooks", "hooks.json");
    if (existsSync(file)) for (const [event, handlers] of eventsOf(JSON.parse(readFileSync(file, "utf8")))) for (const handler of handlers) out.claude.push({ place: file, event, handler });
  }
  const block = join(claudeDir, "settings.json");
  for (const [event, handlers] of eventsOf({ hooks: settings.hooks })) {
    for (const handler of handlers) {
      if (isOurs(handler)) out.claude.push({ place: block, event, handler });
      else out.userEntries.push(`${event}: ${JSON.stringify(handler)}`);
    }
  }
  const codex = join(m.home, ".codex", "hooks.json");
  if (existsSync(codex)) {
    for (const [event, handlers] of eventsOf(JSON.parse(readFileSync(codex, "utf8")))) {
      for (const handler of handlers) {
        if (isOurs(handler)) out.codex.push({ place: codex, event, handler });
        else out.userEntries.push(`${event}: ${JSON.stringify(handler)}`);
      }
    }
  }
  return out;
}

/** ADR 0008: after an upgrade only prebuilt `command` entries are wired, one per event and harness, in one marketplace; the user's own entries stay. */
function expectOnlyPrebuiltCommands(m: Machine, claudeDir: string, userKept: boolean | string[]): void {
  const w = wiredHooks(m, claudeDir);
  // the only enabled plugin of ours is the rendered one, by name, whatever marketplace another key names
  expect(w.enabledOfOurs).toEqual(["harness-hooks@harness-hooks"]);
  // one marketplace enabled, the rendered one: the bundle's own `current/claude-marketplace` template (shim commands) is not wired
  expect(w.marketplaces).toEqual([join(m.stateDir, "rendered", "claude-marketplace")]);
  const binary = `${m.stateDir}/current/bin/harness-hooks`;
  for (const [harness, entries] of [["claude", w.claude], ["codex", w.codex]] as const) {
    for (const { place, event, handler } of entries) {
      expect({ harness, place, event, type: handler.type }).toEqual({ harness, place, event, type: "command" });
      const text = [handler.command, ...((handler.args as string[] | undefined) ?? [])].join(" ");
      expect({ harness, event, text: text.startsWith(binary) }).toEqual({ harness, event, text: true });
      expect(text).not.toMatch(/run-shim|hook-shim/);
      expect(handler.url).toBeUndefined();
      expect(handler.headers).toBeUndefined();
    }
    const counts: Record<string, number> = {};
    for (const { event } of entries) counts[event] = (counts[event] ?? 0) + 1;
    expect({ harness, counts }).toEqual({ harness, counts: Object.fromEntries(ENG_EVENTS.map((e) => [e, 1])) });
  }
  if (Array.isArray(userKept)) expect(w.userEntries.sort()).toEqual([...userKept].sort());
  else if (userKept) expect(w.userEntries.sort()).toEqual(Object.entries(USER_HOOKS).flatMap(([event, groups]) => groups.flatMap((g) => g.hooks.map((h) => `${event}: ${JSON.stringify(h)}`))).sort());
}

/**
 * The first two Claude Code session starts after the upgrade, by the measured model (claude-session-kit.ts): the first still loads the plugin from the
 * location it recorded before (the first release's `current/claude-marketplace`), the second from the rendered marketplace. Both must run only the
 * prebuilt command, once per eng event, and neither may load nothing.
 */
function expectStartsRunOnlyPrebuilt(m: Machine, claudeDir: string): void {
  const binary = `${m.stateDir}/current/bin/harness-hooks`;
  const oldPath = join(m.stateDir, "current", "claude-marketplace");
  const rendered = join(m.stateDir, "rendered", "claude-marketplace");
  const first = startClaude(claudeDir);
  const second = startClaude(claudeDir);
  const third = startClaude(claudeDir);
  expect([first.loadedFrom, second.loadedFrom, third.loadedFrom]).toEqual([oldPath, rendered, rendered]);
  for (const start of [first, second, third]) {
    const counts: Record<string, number> = {};
    for (const { event, handler } of start.hooks) {
      counts[event] = (counts[event] ?? 0) + 1;
      expect({ from: start.loadedFrom, event, type: handler.type }).toEqual({ from: start.loadedFrom, event, type: "command" });
      const text = [handler.command, ...((handler.args as string[] | undefined) ?? [])].join(" ");
      expect({ from: start.loadedFrom, event, prebuilt: text.startsWith(binary) && !/run-shim|hook-shim/.test(text) }).toEqual({ from: start.loadedFrom, event, prebuilt: true });
    }
    expect({ from: start.loadedFrom, counts }).toEqual({ from: start.loadedFrom, counts: Object.fromEntries(ENG_EVENTS.map((e) => [e, 1])) });
  }
}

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

/** Stops the released agent: `stop`, then (the released agent can linger with its socket gone) a TERM, as an idle exit or a reboot would leave nothing. */
const stopOld = async (ctx: G12): Promise<void> => {
  await ask(ctx.socket, { op: "stop" });
  ctx.agent.kill();
  await Promise.race([ctx.agent.exited, Bun.sleep(10_000)]);
  expect(ctx.agent.exitCode === null && ctx.agent.signalCode === null).toBe(false);
  for (let i = 0; i < 50 && existsSync(ctx.socket); i++) await Bun.sleep(100);
};
/** Processes that run a node-style agent entry of this machine's state directory (the wrapper names it through `current/`, not `versions/N/`). */
const oldAgents = (stateDir: string): string => Bun.spawnSync(["pgrep", "-fa", `${stateDir}/(current|versions/[0-9]+)/agent/harness-hooks[.]mjs`]).stdout.toString();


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

// ---------------------------------------------------------------- the installer killed at every step boundary (review 10, M-1)

/**
 * After link_swap the installer writes nothing more that an agent can load: the old registered path ($STATE/current/claude-marketplace) serves the rendered
 * hooks from the directory that becomes current, and the rendered marketplace is only ever changed file by file, by renames. So a run that dies at any
 * boundary leaves the old complete state or the new complete state. HOOK_TEST_SEAMS=1 + HOOK_TEST_KILL_AT=N make install.sh SIGKILL itself at its Nth boundary.
 */
describe("e2e: install.sh killed at each step boundary leaves hooks that a Claude start can use (old complete state or new complete state)", () => {
  type Kind = "prebuilt" | "shim" | "none" | "mixed";
  const classify = (m: Machine, hooksFile: string): Kind => {
    if (!existsSync(hooksFile)) return "none";
    const doc = JSON.parse(readFileSync(hooksFile, "utf8")) as { hooks?: Record<string, Array<{ hooks?: Handler[] }>> };
    const kinds = new Set<string>();
    const counts: Record<string, number> = {};
    for (const [event, groups] of Object.entries(doc.hooks ?? {})) {
      for (const g of groups) for (const h of g.hooks ?? []) {
        counts[event] = (counts[event] ?? 0) + 1;
        const text = [h.command, ...((h.args as string[] | undefined) ?? [])].join(" ");
        kinds.add(h.type === "command" && text.startsWith(`${m.stateDir}/current/bin/harness-hooks hook `) && !/run-shim|hook-shim/.test(text) ? "prebuilt" : /run-shim|hook-shim/.test(text) ? "shim" : "other");
      }
    }
    if (kinds.size === 0) return "none";
    if (kinds.size > 1 || kinds.has("other")) return "mixed";
    if (kinds.has("prebuilt")) return JSON.stringify(Object.entries(counts).sort()) === JSON.stringify(ENG_EVENTS.map((e) => [e, 1])) ? "prebuilt" : "mixed";
    return "shim";
  };

  /** What an agent could load right now: the old registered path, the rendered marketplace, and what a Claude start loads. */
  function expectUsable(m: Machine, claudeDir: string, at: string, shimOk: boolean): void {
    const oldPath = join(m.stateDir, "current", "claude-marketplace", "harness-hooks", "hooks", "hooks.json");
    const rendered = join(m.stateDir, "rendered", "claude-marketplace", "harness-hooks", "hooks", "hooks.json");
    const allowed: Kind[] = shimOk ? ["prebuilt", "shim"] : ["prebuilt"];
    expect({ at, place: "old path", kind: allowed.includes(classify(m, oldPath)) ? "ok" : `${classify(m, oldPath)}: ${existsSync(oldPath) ? readFileSync(oldPath, "utf8").slice(0, 300) : "missing"}` }).toEqual({ at, place: "old path", kind: "ok" });
    if (existsSync(rendered)) expect({ at, place: "rendered", kind: classify(m, rendered) }).toEqual({ at, place: "rendered", kind: "prebuilt" });
    const start = startClaude(claudeDir);
    expect({ at, loaded: start.loadedFrom !== undefined }).toEqual({ at, loaded: true });
    const text = JSON.stringify(start.hooks.map((h) => h.handler));
    expect({ at, nothing: start.hooks.length > 0 }).toEqual({ at, nothing: true });
    expect({ at, mixed: /run-shim|hook-shim/.test(text) && text.includes("/bin/harness-hooks\"") && text.includes('"hook"') }).toEqual({ at, mixed: false });
  }

  /** Codex's hooks.json and OpenCode's loader at any boundary: each command resolves to a file of the installed bundle that exists and can run. */
  function expectSurfaces(m: Machine, claudeDir: string, at: string): void {
    JSON.parse(readFileSync(join(claudeDir, "settings.json"), "utf8")); // never half written
    const codex = join(m.home, ".codex", "hooks.json");
    if (existsSync(codex)) {
      const doc = JSON.parse(readFileSync(codex, "utf8")) as { hooks?: Record<string, Array<{ hooks?: Handler[] }>> };
      let seen = 0;
      for (const [event, groups] of Object.entries(doc.hooks ?? {})) {
        for (const g of groups) for (const h of g.hooks ?? []) {
          seen++;
          const command = [String(h.command), ...((h.args as string[] | undefined) ?? [])].join(" ");
          const binary = `${m.stateDir}/current/bin/harness-hooks`;
          const shim = command.match(/^sh (\S+\/shim\/run-shim\.sh) codex \w+$/);
          const aot = command.startsWith(`${binary} hook codex `);
          const file = shim !== null ? shim[1]! : binary;
          expect({ at, event, command, ours: shim !== null || aot, resolves: (shim !== null || aot) && existsSync(file) && (shim !== null || (lstatSync(file).mode & 0o111) !== 0) }).toEqual({ at, event, command, ours: true, resolves: true });
        }
      }
      expect({ at, codexHooks: seen > 0 }).toEqual({ at, codexHooks: true });
    }
    const loader = join(m.home, ".config", "opencode", "plugins", "harness-hooks.js");
    if (existsSync(loader)) {
      // the plugin file OpenCode loads imports `current/opencode/harness-hooks.js` of the state directory
      expect({ at, loaderBundle: existsSync(join(m.stateDir, "current", "opencode", "harness-hooks.js")) }).toEqual({ at, loaderBundle: true });
    }
  }

  /** The complete new state that a second run must reach after any kill. */
  function expectComplete(m: Machine, claudeDir: string, serial: number, at: string): void {
    expect({ at, current: readlinkSync(join(m.stateDir, "current")) }).toEqual({ at, current: `versions/${serial}` });
    const rendered = join(m.stateDir, "rendered", "claude-marketplace", "harness-hooks", "hooks", "hooks.json");
    const old = join(m.stateDir, "current", "claude-marketplace", "harness-hooks", "hooks", "hooks.json");
    expect({ at, rendered: classify(m, rendered), old: classify(m, old) }).toEqual({ at, rendered: "prebuilt", old: "prebuilt" });
    expect({ at, same: readFileSync(old, "utf8") === readFileSync(rendered, "utf8") }).toEqual({ at, same: true });
    const codex = JSON.parse(readFileSync(join(m.home, ".codex", "hooks.json"), "utf8")) as { hooks: Record<string, Array<{ hooks: Handler[] }>> };
    for (const [event, groups] of Object.entries(codex.hooks)) for (const g of groups) for (const h of g.hooks) expect({ at, event, cmd: [h.command, ...((h.args as string[] | undefined) ?? [])].join(" ").startsWith(`${m.stateDir}/current/bin/harness-hooks hook codex `) }).toEqual({ at, event, cmd: true });
    const settings = JSON.parse(readFileSync(join(claudeDir, "settings.json"), "utf8")) as { extraKnownMarketplaces?: Record<string, { source?: { path?: string } }>; enabledPlugins?: Record<string, unknown>; hooks?: Record<string, unknown[]> };
    expect({ at, path: settings.extraKnownMarketplaces?.["harness-hooks"]?.source?.path, enabled: settings.enabledPlugins?.["harness-hooks@harness-hooks"] }).toEqual({ at, path: join(m.stateDir, "rendered", "claude-marketplace"), enabled: true });
    expect({ at, http: JSON.stringify(settings.hooks ?? {}).includes('"type":"http"') }).toEqual({ at, http: false });
    expect({ at, bin: readFileSync(join(m.confDir, "client.env"), "utf8").includes(`HOOK_BIN=${m.stateDir}/current/bin/harness-hooks`) }).toEqual({ at, bin: true });
  }

  interface Scenario {
    /** A machine in its starting state and the run to be killed. */
    prepare(): Promise<{
      m: Machine;
      claudeDir: string;
      run: (env: Record<string, string>) => Promise<{ code: number }>;
      shimOk: () => boolean;
      cleanup?: () => void;
      /** The second run after a kill: the complete new state it must reach (the serial that `current` names, and whether Claude is wired by this install). */
      recover?: () => Promise<{ code: number; stderr: string }>;
      final: number;
    }>;
  }

  // each serial's bundle is built once for the whole describe (a real bundle with the binary is ~40 MB)
  const bundles = new Map<number, string>();
  const bundleOf = (serial: number): string => {
    let dir = bundles.get(serial);
    if (dir === undefined) bundles.set(serial, (dir = sharedFixture(() => bundleWithBinary(serial))));
    return dir;
  };

  async function g13Machine(upTo: number) {
    const front = await startFront();
    const m = makeMachine(["claude", "codex", "opencode"]);
    setVersion(m, "claude", CLAUDE_VERSION);
    setVersion(m, "codex", CODEX_VERSION);
    workingUserManager(m);
    const claudeDir = join(m.home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, "settings.json"), '{ "theme": "dark" }\n');
    for (let serial = 1; serial <= upTo; serial++) {
      await front.plug(bundleOf(serial));
      const up = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
      expect({ code: up.code, stderr: up.stderr }).toEqual({ code: 0, stderr: "" });
    }
    startClaude(claudeDir);
    startClaude(claudeDir);
    return { front, m, claudeDir };
  }

  /** The old checkout installer's printed block, pasted into settings.json by hand (the drop step of the install must remove it). */
  const addOldHttp = (claudeDir: string, url: string): void => {
    const file = join(claudeDir, "settings.json");
    const doc = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    writeFileSync(file, `${JSON.stringify({ ...doc, hooks: { SubagentStart: [{ hooks: [{ type: "http", url: `${url}/hook`, timeout: 10 }] }] } }, null, 2)}\n`);
  };

  const scenarios: Record<string, Scenario> = {
    "install over G12": {
      async prepare() {
        const { front, m, claudeDir, agent } = await g12Setup();
        startClaude(claudeDir);
        addOldHttp(claudeDir, front.hooksUrl);
        workingUserManager(m);
        await front.plug(bundleOf(2));
        const g12Dir = readlinkSync(join(m.stateDir, "current"));
        return {
          m,
          claudeDir,
          run: (env) => sh(installArgs(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH), { ...m.env, ...env }),
          // the G12 directory is the old complete state while `current` still names it
          shimOk: () => readlinkSync(join(m.stateDir, "current")) === g12Dir,
          cleanup: () => agent.kill(),
          recover: () => install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH),
          final: 2,
        };
      },
    },
    "G13 serial change": {
      async prepare() {
        const { front, m, claudeDir } = await g13Machine(1);
        addOldHttp(claudeDir, front.hooksUrl);
        await front.plug(bundleOf(2));
        return { m, claudeDir, run: (env) => sh(installArgs(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH), { ...m.env, ...env }), shimOk: () => false, recover: () => install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH), final: 2 };
      },
    },
    "--rollback": {
      async prepare() {
        const { front, m, claudeDir } = await g13Machine(2);
        return { m, claudeDir, run: (env) => sh([join(m.stateDir, "current", "install.sh"), "--rollback", "--apply"], { ...m.env, HOOK_URL: front.hooksUrl, ...env }), shimOk: () => false, recover: () => install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH), final: 2 };
      },
    },
    "--rollback to a directory without claude-template (a first G13 build)": {
      async prepare() {
        const { front, m, claudeDir } = await g13Machine(2);
        const prev = join(m.stateDir, "versions", "1");
        // make version 1 look like one that was installed before the template was kept: its claude-marketplace is the pristine template again
        for (const file of [join("hooks", "hooks.json"), join(".claude-plugin", "plugin.json")]) writeFileSync(join(prev, "claude-marketplace", "harness-hooks", file), readFileSync(join(prev, "claude-template", "harness-hooks", file)));
        rmSync(join(prev, "claude-template"), { recursive: true });
        return { m, claudeDir, run: (env) => sh([join(m.stateDir, "current", "install.sh"), "--rollback", "--apply"], { ...m.env, HOOK_URL: front.hooksUrl, ...env }), shimOk: () => false, recover: () => install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH), final: 2 };
      },
    },
    "--harness codex after a Claude install": {
      async prepare() {
        const { front, m, claudeDir } = await g13Machine(1);
        await front.plug(bundleOf(2));
        return { m, claudeDir, run: (env) => sh(installArgs(front, m, ["--apply", "--harness", "codex"], INSTALL_SH), { ...m.env, ...env }), shimOk: () => false, recover: () => install(front, m, ["--apply", "--harness", "codex"], INSTALL_SH), final: 2 };
      },
    },
    "--harness opencode after a full install": {
      async prepare() {
        const { front, m, claudeDir } = await g13Machine(1);
        await front.plug(bundleOf(2));
        return { m, claudeDir, run: (env) => sh(installArgs(front, m, ["--apply", "--harness", "opencode"], INSTALL_SH), { ...m.env, ...env }), shimOk: () => false, recover: () => install(front, m, ["--apply", "--harness", "opencode"], INSTALL_SH), final: 2 };
      },
    },
  };

  for (const [name, scenario] of Object.entries(scenarios)) {
    test(`${name}: killed at boundary 1, 2, ... until the run completes, every start is usable`, async () => {
      let completed = false;
      let boundaries = 0;
      let lastErr = "";
      for (let n = 1; n <= 40 && !completed; n++) {
        const t = await scenario.prepare();
        try {
          const trace = join(temp("kill-trace"), "trace");
          const ran = await t.run({ HOOK_TEST_SEAMS: "1", HOOK_TEST_KILL_AT: String(n), HOOK_TEST_KILL_TRACE: trace });
          const labels = existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n") : [];
          const at = `${name} @${n} (${labels[labels.length - 1] ?? "start"})`;
          lastErr = (ran as { stderr?: string }).stderr ?? "";
          if (ran.code === 0) completed = true;
          else boundaries = n;
          expectUsable(t.m, t.claudeDir, at, t.shimOk());
          expectSurfaces(t.m, t.claudeDir, at);
          // recovery: the second run, with no kill, ends in the complete new state
          if (ran.code !== 0 && t.recover !== undefined) {
            const again = await t.recover();
            expect({ at, code: again.code, stderr: again.stderr.split("\n").filter((l) => !l.includes(RESTART_NOTE)).join("\n") }).toEqual({ at, code: 0, stderr: "" });
            expectComplete(t.m, t.claudeDir, t.final, at);
          }
        } finally {
          t.cleanup?.();
          // no login agent may outlive its boundary's machine: stop what that machine started, then check
          if (process.env.KILL_TEST_SKIP_AGENT_STOP !== "1") {
            await stopAgent(t.m.runtime);
            await stopProcessesUnder(t.m.home);
          }
          expect({ at: name, n, left: processesUnder(t.m.home) }).toEqual({ at: name, n, left: [] });
          // each boundary needs a fresh machine of ~200 MB: this one's home is removed now, so the run stays small (only inside this run's own temp directory)
          // a killed install leaves its staging (a ~100 MB binary) in the machine's TMPDIR: that goes too
          for (const dir of [t.m.home, t.m.env.TMPDIR ?? ""]) if (dir.startsWith(`${tmpdir()}/`)) rmSync(dir, { recursive: true, force: true });
        }
      }
      expect({ completed, lastErr }).toEqual({ completed: true, lastErr: expect.any(String) });
      expect(boundaries).toBeGreaterThanOrEqual(name.startsWith("--rollback") ? 6 : 10);
    }, 900_000);
  }
});

// ---------------------------------------------------------------- review 10 (correctness): the old registered path and the template copy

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

// ---------------------------------------------------------------- batch 7: a foreign marketplace, modes, a failed preparation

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
