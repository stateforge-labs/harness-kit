// Shared code of the installer-upgrade*.test.ts files (split to keep each file near 500 s in CI): the released-installer build, the G12 setup and the
// wiring checks. Not a test file; each test file registers its own beforeAll and afterAll.
import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CLAUDE_VERSION, CODEX_VERSION, bundleWithBinary, setVersion } from "./installer-binary-kit.ts";
import { startClaude } from "./claude-session-kit.ts";
import { installArgs, sharedFixture, stopAgent, stopProcessesUnder, processesUnder, INSTALL_SH, install, makeMachine, sh, startFront, temp, workingUserManager, type Front, type Machine } from "./installer-kit.ts";

// The tests that use the released installer need its commit and `ss`; a missing one is a failure (a skipped upgrade test would report green).
export function releasedGuard(): void {
  if (!released) throw new Error(`the commit ${RELEASED} (the released installer) is not in this clone: fetch it (git fetch --depth=1 origin ${RELEASED_FULL}); this test must not be skipped`);
  for (const tool of ["ss", "pgrep"]) if (Bun.which(tool) === null) throw new Error(`${tool} is needed by the upgrade tests and is not on PATH (CI installs iproute2 and procps)`);
}



// Upgrade from the installer that is released today (G12: no relay, no units, no --uninstall) to this one, with the G12 login agent running.


export const RELEASED = "e2aa051";
export const RELEASED_FULL = "e2aa051e6deb5daaa8ffebabe6721c4cc1575e20";
export const REPO = join(import.meta.dir, "..", "..", "..", "..");
// A missing git (ENOENT only) counts as no released commit (the test listing runs where none is installed); Bun.spawnSync throws on it, and any other error is thrown on.
export const released = (() => {
  try {
    return Bun.spawnSync(["git", "-C", REPO, "cat-file", "-e", `${RELEASED}^{commit}`]).exitCode === 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
})();

/** Printed when a first-release install is upgraded on a host without a systemd user manager. */
export const RESTART_NOTE = "restart open Claude and Codex sessions: sessions opened before this upgrade cannot restart the login agent on a host without a systemd user manager";
export const withoutNote = (stderr: string): string => stderr.split("\n").filter((l) => !l.includes(RESTART_NOTE)).join("\n");

export const NOT_A_STUB = "a".repeat(40);

/** The released tree, exported from git, with the workspace links the build needs; builds its bundle and returns it with its install.sh. */
export function releasedBuild(): { bundle: string; script: string } {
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

export const ask = (socket: string, request: Record<string, unknown>): Promise<Record<string, unknown> | undefined> =>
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
export const listAll = (m: Machine): string[] => {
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

export interface G12 {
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
export async function g12Setup(): Promise<G12> {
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


export const ENG_EVENTS = ["PostToolUse", "PreToolUse", "SessionStart", "SubagentStart", "SubagentStop"];
/** A hook the user wired themself in Claude's settings.json: it is not ours and must survive every upgrade. */
export const USER_HOOKS = { Notification: [{ hooks: [{ type: "command", command: "/usr/bin/true user-own-notification" }] }], PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/usr/bin/true user-own-pretool" }] }] };

/** Adds the user's own hook to Claude's settings.json (the released install wrote the marketplace keys; they are kept). */
export function addUserHooks(claudeDir: string): void {
  const file = join(claudeDir, "settings.json");
  const doc = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  writeFileSync(file, `${JSON.stringify({ ...doc, hooks: USER_HOOKS }, null, 2)}\n`);
}

export type Handler = Record<string, unknown>;
export interface Wired {
  claude: { place: string; event: string; handler: Handler }[];
  codex: { place: string; event: string; handler: Handler }[];
  marketplaces: string[];
  /** Keys of enabledPlugins that are on and name our plugin, whatever the marketplace. */
  enabledOfOurs: string[];
  userEntries: string[];
}

/** Ours: the prebuilt command, the shim, or an `http` hook to <url>/hook or <url>/hook/<harness> (what the checkout installer's old claude target printed). */
export const OLD_HTTP_URL = /\/hook(\/[a-z0-9-]+)?\/?$/;
export const isOurs = (handler: Handler): boolean => /harness-hooks|run-shim|hook-shim/.test(JSON.stringify(handler)) || (handler.type === "http" && typeof handler.url === "string" && OLD_HTTP_URL.test(handler.url));
export const eventsOf = (doc: unknown): [string, Handler[]][] =>
  Object.entries(((doc as { hooks?: Record<string, { hooks?: Handler[] }[]> }).hooks ?? {})).map(([event, groups]) => [event, groups.flatMap((g) => g.hooks ?? [])]);

/** Every place a Claude or Codex hook of ours can be wired after an upgrade: the plugins Claude's settings.json enables (each marketplace path it names), a `hooks` block there, and Codex's hooks.json. */
export function wiredHooks(m: Machine, claudeDir: string): Wired {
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
export function expectOnlyPrebuiltCommands(m: Machine, claudeDir: string, userKept: boolean | string[]): void {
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
export function expectStartsRunOnlyPrebuilt(m: Machine, claudeDir: string): void {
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


/** Stops the released agent: `stop`, then (the released agent can linger with its socket gone) a TERM, as an idle exit or a reboot would leave nothing. */
export const stopOld = async (ctx: G12): Promise<void> => {
  await ask(ctx.socket, { op: "stop" });
  ctx.agent.kill();
  await Promise.race([ctx.agent.exited, Bun.sleep(10_000)]);
  expect(ctx.agent.exitCode === null && ctx.agent.signalCode === null).toBe(false);
  for (let i = 0; i < 50 && existsSync(ctx.socket); i++) await Bun.sleep(100);
};
/** Processes that run a node-style agent entry of this machine's state directory (the wrapper names it through `current/`, not `versions/N/`). */
export const oldAgents = (stateDir: string): string => Bun.spawnSync(["pgrep", "-fa", `${stateDir}/(current|versions/[0-9]+)/agent/harness-hooks[.]mjs`]).stdout.toString();





// ---------------------------------------------------------------- the installer killed at every step boundary (review 10, M-1)


// ---------------------------------------------------------------- review 10 (correctness): the old registered path and the template copy


// ---------------------------------------------------------------- batch 7: a foreign marketplace, modes, a failed preparation





/**
 * After link_swap the installer writes nothing more that an agent can load: the old registered path ($STATE/current/claude-marketplace) serves the rendered
 * hooks from the directory that becomes current, and the rendered marketplace is only ever changed file by file, by renames. So a run that dies at any
 * boundary leaves the old complete state or the new complete state. HOOK_TEST_SEAMS=1 + HOOK_TEST_KILL_AT=N make install.sh SIGKILL itself at its Nth boundary.
 */
export function defineKillTests(include: (scenario: string) => boolean): void {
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
      if (!include(name)) continue;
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
}
