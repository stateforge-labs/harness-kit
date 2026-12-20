import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { CLAUDE_VERSION, CODEX_VERSION, bundleWithBinary, prepareBinary, setVersion } from "./installer-binary-kit.ts";
import { INSTALL_SH, cleanupAll, install, makeMachine, sh, startFront, temp, workingUserManager, type Machine } from "./installer-kit.ts";

// Upgrade from the installer that is released today (G12: no relay, no units, no --uninstall) to this one, with the G12 login agent running.

afterAll(cleanupAll);
beforeAll(prepareBinary, 120_000);

const RELEASED = "e2aa051";
const REPO = join(import.meta.dir, "..", "..", "..", "..");
const released = Bun.spawnSync(["git", "-C", REPO, "cat-file", "-e", `${RELEASED}^{commit}`]).exitCode === 0;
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

describe.skipIf(!released)("e2e: upgrade from the released installer, with its login agent running", () => {
  test("the G13 install over a G12 install keeps the login, replaces the agent, re-renders the hooks; --uninstall leaves nothing of either", async () => {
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
    const g12Files = listAll(m);
    expect(g12Files.some((f) => f.includes("/harness-hooks/current/")) || existsSync(join(m.stateDir, "current"))).toBe(true);
    expect(existsSync(join(m.home, ".config", "systemd"))).toBe(false);

    // --- G13: the new installer over it, no login file, the G12 agent still running
    workingUserManager(m);
    await front.plug(bundleWithBinary(2));
    const up = await install(front, m, ["--apply", "--claude-config-dir", claudeDir], INSTALL_SH);
    expect({ code: up.code, stderr: up.stderr }).toEqual({ code: 0, stderr: "" });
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
    // re-rendered as G13 chooses: the binary or http, no G12 shim command left
    const hooks = readFileSync(join(m.stateDir, "rendered", "claude-marketplace", "harness-hooks", "hooks", "hooks.json"), "utf8");
    expect(hooks).not.toContain("run-shim.sh");
    expect(readFileSync(join(m.home, ".codex", "hooks.json"), "utf8")).not.toContain("run-shim.sh");
    expect(readFileSync(join(m.confDir, "client.env"), "utf8")).toContain("HOOK_BIN=");

    // --- --uninstall of G13 removes what both versions wrote
    const gone = await sh([join(m.stateDir, "current", "install.sh"), "--uninstall", "--apply"], m.env);
    expect({ code: gone.code, stderr: gone.stderr }).toEqual({ code: 0, stderr: "" });
    await Bun.sleep(300);
    const left = listAll(m).filter((f) => !empty.includes(f));
    expect(left).toEqual([]);
    expect(JSON.parse(readFileSync(join(claudeDir, "settings.json"), "utf8"))).toEqual({ theme: "dark" });
  }, 300_000);
});
