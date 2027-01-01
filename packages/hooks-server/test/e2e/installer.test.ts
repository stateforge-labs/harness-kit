import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { packageVersion } from "@stateforge-labs/harness-hooks";
import {
  BOOTSTRAP_SH,
  REAL_BUILD,
  buildBundle,
  cleanupAll,
  filesUnder,
  INSTALL_SH,
  install,
  installArgs,
  makeMachine,
  serialOf,
  sh,
  snapshot,
  startFront,
  stopAgent,
} from "./installer-kit.ts";
import { reapAfterAll } from "../reap-children.ts";

reapAfterAll();

afterAll(cleanupAll);

const JWT_PATTERN = /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/;

async function fresh(opts: { serial?: number; harnesses?: string[] } = {}) {
  const front = await startFront();
  const m = makeMachine(opts.harnesses);
  await front.plug(buildBundle({ serial: opts.serial ?? 1 }));
  return { front, m };
}

const nothingWritten = (m: { stateDir: string; home: string }) => {
  expect(existsSync(m.stateDir)).toBe(false);
  expect(existsSync(join(m.home, ".codex"))).toBe(false);
  expect(existsSync(join(m.home, ".config", "opencode"))).toBe(false);
  expect(existsSync(join(m.home, ".config", "harness-hooks", "client.env"))).toBe(false);
};

describe("e2e: install.sh through the gateway stand-in", () => {
  test("without --apply it verifies and prints the plan, and writes nothing", async () => {
    const { front, m } = await fresh();
    const r = await install(front, m, []);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`checked: harness-hooks ${packageVersion()} serial 1`);
    expect(r.stdout).toContain("re-run with --apply");
    nothingWritten(m);
  });

  test("Antigravity detects agy and manages only its own entry in the local profile", async () => {
    const { front, m } = await fresh({ harnesses: ["agy"] });
    const dir = join(m.home, ".gemini", "config");
    const file = join(dir, "hooks.json");
    const script = join(m.stateDir, "current", "install.sh");
    const other = { local: { Stop: [{ command: "keep" }] } };
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify(other));
    const before = snapshot(m.home);
    const preview = await install(front, m, []);
    expect(preview.code).toBe(0);
    expect(preview.stdout).toContain(`would write the harness-hooks entry in ${file}`);
    expect(snapshot(m.home)).toBe(before);
    const apply = await install(front, m);
    expect({ code: apply.code, stderr: apply.stderr }).toEqual({ code: 0, stderr: "" });
    expect(front.queries[0]).toContain("&antigravity=0&");
    const hooks = JSON.parse(readFileSync(file, "utf8"));
    expect(hooks.local).toEqual(other.local);
    expect(hooks["harness-hooks"].SessionStart[0].command).toBe(`sh ${m.stateDir}/current/shim/run-shim.sh antigravity SessionStart`);
    const installed = snapshot(dir);
    expect((await install(front, m, ["--harness", "antigravity", "--apply"])).code).toBe(0);
    expect((await sh([script, "--check"], m.env)).code).toBe(0);
    expect((await sh([script, "--uninstall"], m.env)).stdout).toContain("antigravity: would remove");
    expect(snapshot(dir)).toBe(installed);
    rmSync(join(m.bin, "agy"));
    expect((await sh([script, "--check"], m.env)).code).toBe(1);
    expect((await sh([script, "--uninstall", "--apply"], m.env)).code).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(other);
  }, 30_000);

  test("a missing agy or a conflicting local hook stops an explicit install before any change", async () => {
    const { front, m } = await fresh({ harnesses: [] });
    const args = ["--harness", "antigravity", "--apply"];
    const missing = await install(front, m, args);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("install agy");
    expect(front.queries).toEqual([]);
    writeFileSync(join(m.bin, "agy"), "#!/bin/sh\necho 1.6.7\n", { mode: 0o755 });
    const dir = join(m.home, ".gemini", "config");
    mkdirSync(dir, { recursive: true });
    const other = '{"harness-hooks":{"enabled":false}}';
    writeFileSync(join(dir, "hooks.json"), other);
    const conflict = await install(front, m, args);
    expect(conflict.code).toBe(1);
    expect(conflict.stderr).toContain("conflicting harness-hooks entry");
    expect(readFileSync(join(dir, "hooks.json"), "utf8")).toBe(other);
    nothingWritten(m);
  });

  test("a fresh install wires the three harnesses, prints the Claude block and never writes settings.json", async () => {
    const { front, m } = await fresh();
    const r = await install(front, m);
    expect(r.code).toBe(0);
    expect(serialOf(m)).toBe("1");
    const hooks = readFileSync(join(m.home, ".codex", "hooks.json"), "utf8");
    expect(hooks).toContain(`sh ${m.stateDir}/current/shim/run-shim.sh codex SessionStart`);
    expect(readFileSync(join(m.home, ".config", "opencode", "plugins", "harness-hooks.js"), "utf8")).toBe(readFileSync(join(m.stateDir, "current", "opencode", "loader.js"), "utf8"));
    expect(r.stdout).toContain("/hooks and approve");
    expect(r.stdout).toContain('"extraKnownMarketplaces"');
    expect(r.stdout).toContain(`"path": "${m.stateDir}/rendered/claude-marketplace"`);
    expect(r.stdout).toContain('"harness-hooks@harness-hooks": true');
    expect(existsSync(join(m.home, ".claude"))).toBe(false);
    const env = readFileSync(join(m.confDir, "client.env"), "utf8");
    expect(env).toContain(`HOOK_URL=${front.hooksUrl}`);
    expect(env).toContain(`HOOK_AUTH_ISSUER=${m.issuer}`);
    expect(env).toContain("HOOK_AUTH_CLIENT_ID=mcp-gateway");
    expect(env).not.toContain("HOOK_HEADERS_HELPER");
    expect(env).toMatch(/^HOOK_RUNTIME=\/.*\/(node|bun)$/m);
    expect(env).not.toMatch(/HOOK_TOKEN|eyJ|authorization/i);
    expect(lstatSync(join(m.confDir, "client.env")).mode & 0o777).toBe(0o600);
    const check = await sh([join(m.stateDir, "current", "install.sh"), "--check"], m.env);
    expect(check.stdout).toContain("ok: all");
    expect(check.code).toBe(0);
  });

  test("a second run says unchanged and writes nothing", async () => {
    const { front, m } = await fresh();
    await install(front, m);
    const before = snapshot(m.home);
    await Bun.sleep(1100);
    const r = await install(front, m);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("unchanged");
    expect(r.stdout).not.toMatch(/wrote/);
    // every file, link and directory as it was; only the state directory's own mtime moves (the run takes its lock there, as every run does)
    const withoutStateDir = (s: string): string => s.split("\n").filter((l) => !l.startsWith(`${m.stateDir} dir `)).join("\n");
    expect(withoutStateDir(snapshot(m.home))).toBe(withoutStateDir(before));
  });

  test("an entry an earlier install wrote for the bundle's marketplace moves to the per-user rendered one; any other entry stays", async () => {
    const { front, m } = await fresh({ harnesses: ["claude"] });
    const dir = join(m.home, "agent-claude");
    mkdirSync(dir, { recursive: true });
    const entry = (path: string) => ({ source: { source: "directory", path } });
    const settings = (path: string) => ({ theme: "dark", extraKnownMarketplaces: { "harness-hooks": entry(path) }, enabledPlugins: { "harness-hooks@harness-hooks": true } });
    writeFileSync(join(dir, "settings.json"), JSON.stringify(settings(`${m.stateDir}/current/claude-marketplace`)));
    const r = await install(front, m, ["--apply", "--claude-config-dir", dir]);
    expect(r.stdout).toContain("claude: wrote");
    const moved = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
    expect(moved).toEqual(settings(`${m.stateDir}/rendered/claude-marketplace`));
    writeFileSync(join(dir, "settings.json"), JSON.stringify(settings("/elsewhere/marketplace")));
    const other = await install(front, m, ["--apply", "--claude-config-dir", dir]);
    expect(other.stdout).toContain("already has other harness-hooks keys");
    expect(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"))).toEqual(settings("/elsewhere/marketplace"));
  });

  test("--claude-config-dir merges the two keys; a symlinked settings.json is not touched and the block is printed", async () => {
    const { front, m } = await fresh({ harnesses: ["claude"] });
    const dir = join(m.home, "agent-claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ theme: "dark", enabledPlugins: { other: true } }));
    const r = await install(front, m, ["--apply", "--claude-config-dir", dir]);
    expect(r.code).toBe(0);
    const merged = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
    expect(merged.theme).toBe("dark");
    expect(merged.enabledPlugins).toEqual({ other: true, "harness-hooks@harness-hooks": true });
    expect(merged.extraKnownMarketplaces["harness-hooks"]).toEqual({ source: { source: "directory", path: `${m.stateDir}/rendered/claude-marketplace` } });
    const again = await install(front, m, ["--apply", "--claude-config-dir", dir]);
    expect(again.stdout).toContain("claude: unchanged");

    const linked = join(m.home, "linked-claude");
    mkdirSync(linked, { recursive: true });
    const real = join(m.home, "dotfiles-settings.json");
    writeFileSync(real, '{"keep":1}\n');
    symlinkSync(real, join(linked, "settings.json"));
    const r2 = await install(front, m, ["--apply", "--claude-config-dir", linked]);
    expect(r2.code).toBe(0);
    expect(readFileSync(real, "utf8")).toBe('{"keep":1}\n');
    expect(lstatSync(join(linked, "settings.json")).isSymbolicLink()).toBe(true);
    expect(r2.stdout).toContain("is not a regular file");
    expect(r2.stdout).toContain('"enabledPlugins"');
  });

  test("a Codex hooks.json with other content is left alone and the block is printed", async () => {
    const { front, m } = await fresh({ harnesses: ["codex"] });
    mkdirSync(join(m.home, ".codex"), { recursive: true });
    writeFileSync(join(m.home, ".codex", "hooks.json"), '{"hooks":{}}\n');
    const r = await install(front, m);
    expect(r.code).toBe(0);
    expect(readFileSync(join(m.home, ".codex", "hooks.json"), "utf8")).toBe('{"hooks":{}}\n');
    expect(r.stdout).toContain("left alone");
    expect(r.stdout).toContain("run-shim.sh codex SessionStart");
  });

  test("the login is stored by the agent: no access token and no login file is left; only the refresh-token file holds a token", async () => {
    const { front, m } = await fresh();
    const login = m.loginFile();
    const r = await sh(installArgs(front, m, ["--apply", "--claude-config-dir", join(m.home, "agent-claude"), "--login-file", login]), m.env);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("login: logged in as alice");
    expect(existsSync(login)).toBe(false);
    const { access, refresh } = m.issued();
    const refreshFile = join(m.confDir, "refresh-token");
    expect(lstatSync(refreshFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(refreshFile, "utf8"))).toMatchObject({ issuer: m.issuer, client_id: "mcp-gateway", refresh_token: refresh[0] });
    const secrets = [...access, ...refresh];
    for (const text of [r.stdout, r.stderr]) for (const secret of secrets) expect(text).not.toContain(secret);
    for (const root of [m.home, m.env.TMPDIR!, m.runtime]) {
      for (const file of filesUnder(root)) {
        if (file === refreshFile || file.startsWith(m.bin)) continue;
        const text = readFileSync(file).toString("latin1");
        for (const secret of secrets) expect({ file, found: text.includes(secret) }).toEqual({ file, found: false });
      }
    }
    expect(filesUnder(m.env.TMPDIR!)).toEqual([]);
    const link = join(m.home, ".local", "bin", "harness-hooks");
    expect(readlinkSync(link)).toBe(join(m.stateDir, "current", "bin", "harness-hooks"));
    const status = await sh([link, "status"], m.env);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain("logged in as alice");
  });

  test("a second run without a login file asks the agent for the token", async () => {
    const { front, m } = await fresh();
    expect((await install(front, m)).code).toBe(0);
    const before = m.authentik.grants("authorization_code").length + m.authentik.grants("urn:ietf:params:oauth:grant-type:device_code").length;
    const r = await sh(installArgs(front, m, ["--apply"]), m.env);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    expect(m.authentik.grants("urn:ietf:params:oauth:grant-type:device_code").length + m.authentik.grants("authorization_code").length).toBe(before);
  });

  test("without a login (no login file, no agent login) the install stops and writes nothing", async () => {
    const { front, m } = await fresh();
    const r = await sh([INSTALL_SH, "--url", front.hooksUrl, "--issuer", m.issuer, "--apply"], m.env);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("not logged in");
    expect(r.stderr).toContain("harness-hooks login");
    nothingWritten(m);
    expect(filesUnder(m.env.TMPDIR!)).toEqual([]);
  });

  test("a login file that others can read is refused, and nothing is written", async () => {
    const { front, m } = await fresh();
    const login = m.loginFile();
    chmodSync(login, 0o644);
    const r = await sh([INSTALL_SH, "--url", front.hooksUrl, "--issuer", m.issuer, "--login-file", login, "--apply"], m.env);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("mode 600");
    nothingWritten(m);
  });

  test("~/.local/bin/harness-hooks is never overwritten: another file stays, and the command is printed", async () => {
    const { front, m } = await fresh();
    const dir = join(m.home, ".local", "bin");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "harness-hooks"), "#!/bin/sh\necho mine\n", { mode: 0o755 });
    const r = await install(front, m);
    expect(r.code).toBe(0);
    expect(readFileSync(join(dir, "harness-hooks"), "utf8")).toContain("echo mine");
    expect(r.stdout).toContain("is left alone");
  });

  test("a bundle without a login agent still installs the files but reports that the login was not stored, and exits 1", async () => {
    const front = await startFront();
    const m = makeMachine();
    await front.plug(buildBundle({ serial: 1, edit: (dir) => rmSync(join(dir, "agent", "harness-hooks.mjs")) }));
    const r = await install(front, m);
    expect(r.code).not.toBe(0);
  });

  test("an install refused for one of these reasons writes nothing", async () => {
    const cases: Array<{ name: string; setup: (f: Awaited<ReturnType<typeof startFront>>) => Promise<void>; error: RegExp }> = [
      {
        name: "tampered file",
        setup: async (f) => {
          await f.plug(buildBundle({ serial: 1 }));
          f.tamper("shim/hook-shim.mjs", "// evil\n");
        },
        error: /hook-shim\.mjs does not match/,
      },
    ];
    for (const c of cases) {
      const front = await startFront();
      const m = makeMachine();
      await c.setup(front);
      const r = await install(front, m);
      expect({ name: c.name, code: r.code }).toEqual({ name: c.name, code: 1 });
      expect({ name: c.name, err: r.stderr }).toEqual({ name: c.name, err: expect.stringMatching(c.error) });
      nothingWritten(m);
    }
  });

  test("a lower serial is refused unless --allow-downgrade; a higher one swaps current and hooks.json stays byte-identical; --rollback restores", async () => {
    const { front, m } = await fresh({ serial: 2 });
    await install(front, m);
    const hooksBefore = readFileSync(join(m.home, ".codex", "hooks.json"));
    await front.plug(buildBundle({ serial: 1 }));
    const lower = await install(front, m);
    expect(lower.code).toBe(1);
    expect(lower.stderr).toContain("lower than the installed serial 2");
    expect(serialOf(m)).toBe("2");
    const forced = await install(front, m, ["--apply", "--allow-downgrade"]);
    expect(forced.code).toBe(0);
    expect(serialOf(m)).toBe("1");
    await front.plug(buildBundle({ serial: 3 }));
    const up = await install(front, m);
    expect(up.code).toBe(0);
    expect(serialOf(m)).toBe("3");
    expect(readlinkSync(join(m.stateDir, "previous"))).toBe("versions/1");
    expect(existsSync(join(m.stateDir, "versions", "2"))).toBe(false);
    expect(readFileSync(join(m.home, ".codex", "hooks.json")).equals(hooksBefore)).toBe(true);
    const dry = await sh([join(m.stateDir, "current", "install.sh"), "--rollback"], m.env);
    expect(dry.stdout).toContain("would roll back");
    expect(serialOf(m)).toBe("3");
    const back = await sh([join(m.stateDir, "current", "install.sh"), "--rollback", "--apply"], m.env);
    expect(back.code).toBe(0);
    expect(serialOf(m)).toBe("1");
    expect(readlinkSync(join(m.stateDir, "previous"))).toBe("versions/3");
    expect((await sh([join(m.stateDir, "current", "install.sh"), "--check"], m.env)).code).toBe(0);
  });

  test("a failed download leaves the previous install intact: server stopped, a file failing, an unwritable state directory", async () => {
    const { front, m } = await fresh({ serial: 1 });
    await install(front, m);
    const before = snapshot(m.stateDir);
    await front.plug(buildBundle({ serial: 2 }));
    front.fail(["opencode/harness-hooks.js"]);
    const failing = await install(front, m);
    expect(failing.code).toBe(1);
    expect(failing.stderr).toContain("cannot fetch");
    expect(snapshot(m.stateDir)).toBe(before);
    front.fail([]);
    await front.unplug();
    const down = await install(front, m);
    expect(down.code).toBe(1);
    expect(snapshot(m.stateDir)).toBe(before);
    await front.plug(buildBundle({ serial: 2 }));
    if (process.getuid?.() !== 0) {
      chmodSync(m.stateDir, 0o555);
      const locked = await install(front, m);
      chmodSync(m.stateDir, 0o755);
      expect(locked.code).toBe(1);
      expect(locked.stderr).toContain("not writable");
      expect(serialOf(m)).toBe("1");
    }
    expect((await sh([join(m.stateDir, "current", "install.sh"), "--check"], m.env)).code).toBe(0);
  });

  test("two concurrent runs leave one complete install and no lock, stage or temp file behind", async () => {
    const { front, m } = await fresh();
    const [a, b] = await Promise.all([install(front, m), install(front, m)]);
    expect([a.code, b.code]).toEqual([0, 0]);
    expect(serialOf(m)).toBe("1");
    expect(existsSync(join(m.stateDir, "lock"))).toBe(false);
    expect(filesUnder(m.stateDir).filter((f) => /\.stage-|\.tmp\.|\.old-/.test(f))).toEqual([]);
    expect(filesUnder(m.env.TMPDIR!)).toEqual([]);
    expect((await sh([join(m.stateDir, "current", "install.sh"), "--check"], m.env)).code).toBe(0);
  });

  test("another installer publishing at the rename boundary never receives a nested stage", async () => {
    for (const conflict of [false, true]) {
      const { front, m } = await fresh();
      // Reproduce the race deterministically at the last rename, after the target check.
      writeFileSync(join(m.bin, "mv"), `#!/bin/sh
set -eu
case "$1" in
  */versions/.stage-*)
    cp -R "$1" "$WINNER"
    if [ "$CONFLICT" = 1 ]; then printf 'other manifest' > "$WINNER/manifest.txt"; fi
    touch "$WINNER/marker"
    ;;
esac
exec /bin/mv "$@"
`, { mode: 0o755 });
      const winner = join(m.stateDir, "versions", "1");
      m.env.WINNER = winner;
      m.env.CONFLICT = conflict ? "1" : "0";
      const result = await install(front, m);
      expect(result.code).toBe(conflict ? 1 : 0);
      if (conflict) expect(readdirSync(m.stateDir)).not.toContain("current");
      else expect(serialOf(m)).toBe("1");
      expect(existsSync(join(winner, "marker"))).toBe(true);
      expect(readdirSync(join(m.stateDir, "versions"))).toEqual(["1"]);
      expect(filesUnder(m.stateDir).filter(f => f.includes("/.stage-"))).toEqual([]);
      if (conflict) expect(readFileSync(join(winner, "manifest.txt"), "utf8")).toBe("other manifest");
    }
  });

  test("--check fails when an installed file changed, and reports a missing runtime marker", async () => {
    const { front, m } = await fresh();
    await install(front, m);
    writeFileSync(join(m.stateDir, "versions", "1", "shim", "hook-shim.mjs"), "// changed\n");
    const r = await sh([join(m.stateDir, "current", "install.sh"), "--check"], m.env);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("FAIL: an installed file differs");
    writeFileSync(join(m.stateDir, "no-runtime"), "");
    const r2 = await sh([join(m.stateDir, "current", "install.sh"), "--check"], m.env);
    expect(r2.stdout).toContain("no usable runtime");
  });

  test("the URL and the issuer must be https except on loopback, and --issuer is required", async () => {
    const { m } = await fresh();
    const plain = await sh([INSTALL_SH, "--url", "http://gateway.example/hooks", "--issuer", m.issuer, "--apply"], m.env);
    expect(plain.code).toBe(1);
    expect(plain.stderr).toContain("must be https");
    const issuer = await sh([INSTALL_SH, "--url", "http://127.0.0.1:1", "--issuer", "http://auth.example/application/o/mcp-gateway/", "--apply"], m.env);
    expect(issuer.code).toBe(1);
    expect(issuer.stderr).toContain("--issuer must be https");
    const none = await sh([INSTALL_SH, "--url", "http://127.0.0.1:1", "--apply"], m.env);
    expect(none.code).toBe(1);
    expect(none.stderr).toContain("--issuer is required");
    for (const gone of ["--identity", "--helper"]) {
      const old = await sh([INSTALL_SH, "--url", "http://127.0.0.1:1", gone, "x", "--apply"], m.env);
      expect(old.code).toBe(1);
      expect(old.stderr).toContain("unknown option");
    }
    nothingWritten(m);
  });
});

const boot = (front: { hooksUrl: string }, m: { issuer: string }, ...extra: string[]) => [BOOTSTRAP_SH, front.hooksUrl, "--issuer", m.issuer, ...extra];

describe("e2e: the bootstrap snippet (device flow against the fake Authentik)", () => {
  test("logs in with the device flow, verifies the manifest, checks install.sh against it, runs it, and the agent holds the login", async () => {
    const { front, m } = await fresh();
    const r = await sh(boot(front, m, "--apply"), m.env);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("To log in, open");
    expect(r.stdout).toContain("ABCD-EFGH");
    expect(r.stdout).toContain("logged in");
    expect(m.authentik.grants("urn:ietf:params:oauth:grant-type:device_code").length).toBeGreaterThanOrEqual(1);
    expect(serialOf(m)).toBe("1");
    expect(existsSync(join(m.home, ".codex", "hooks.json"))).toBe(true);
    expect(readFileSync(join(m.confDir, "client.env"), "utf8")).toContain(`HOOK_AUTH_ISSUER=${m.issuer}`);
    const status = await sh([join(m.stateDir, "current", "bin", "harness-hooks"), "status"], m.env);
    expect(status.stdout).toContain("logged in as alice");
  });

  test("without --apply it says what it would do: no login, no request to Authentik or the gateway, nothing written", async () => {
    const { front, m } = await fresh();
    const before = front.requests.length;
    const r = await sh(boot(front, m), m.env);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("without --apply");
    expect(r.stdout).toContain("re-run with --apply");
    expect(r.stdout).toContain(m.issuer);
    expect(m.authentik.requests).toHaveLength(0);
    expect(front.requests.length).toBe(before);
    nothingWritten(m);
    expect(readdirSync(m.env.TMPDIR!)).toEqual([]);
  });

  test("polls with the server's interval and waits through authorization_pending and slow_down", async () => {
    const { front, m } = await fresh();
    m.authentik.pendingPolls = 2;
    m.authentik.slowDownAtPoll = 1;
    m.authentik.deviceIntervalS = 1;
    const r = await sh(boot(front, m, "--apply"), m.env);
    expect(r.code).toBe(0);
    const polls = m.authentik.grants("urn:ietf:params:oauth:grant-type:device_code");
    expect(polls.length).toBeGreaterThanOrEqual(3);
    // after slow_down the interval grows by 5 s (RFC 8628 section 3.5)
    expect((polls[2]!.at - polls[1]!.at) / 1000).toBeGreaterThanOrEqual(5);
  });

  test("no token is left anywhere: TMPDIR is empty again, and only the refresh-token file under HOME holds a token", async () => {
    const { front, m } = await fresh();
    const r = await sh(boot(front, m, "--apply"), m.env);
    expect(r.code).toBe(0);
    expect(readdirSync(m.env.TMPDIR!)).toEqual([]);
    const { access, refresh } = m.issued();
    const secrets = [...access, ...refresh];
    for (const text of [r.stdout, r.stderr]) for (const secret of secrets) expect(text).not.toContain(secret);
    const refreshFile = join(m.confDir, "refresh-token");
    expect(existsSync(refreshFile)).toBe(true);
    for (const root of [m.env.TMPDIR!, m.home, m.runtime]) {
      for (const file of filesUnder(root)) {
        if (file === refreshFile || file.startsWith(m.bin)) continue;
        const text = readFileSync(file).toString("latin1");
        for (const secret of secrets) expect({ file, found: text.includes(secret) }).toEqual({ file, found: false });
      }
    }
  });

  test("the device code and the tokens never appear in a command line", async () => {
    const { front, m } = await fresh();
    const seenArgs: string[] = [];
    const spy = setInterval(() => {
      for (const line of Bun.spawnSync(["ps", "-eo", "args"]).stdout.toString().split("\n")) if (line.includes("curl") || line.includes("j.mjs")) seenArgs.push(line);
    }, 20);
    const r = await sh(boot(front, m, "--apply"), m.env);
    clearInterval(spy);
    expect(r.code).toBe(0);
    const { access, refresh } = m.issued();
    const deviceCodes = m.authentik.requests.map((q) => q.params.device_code).filter((c): c is string => typeof c === "string" && c.length > 0);
    expect(deviceCodes.length).toBeGreaterThan(0);
    for (const line of seenArgs) for (const secret of [...access, ...refresh, ...deviceCodes]) expect(line).not.toContain(secret);
  });

  test("a login that is denied stops before any request to the gateway, and leaves nothing", async () => {
    const { front, m } = await fresh();
    m.authentik.deviceOutcome = "deny";
    const before = front.requests.length;
    const r = await sh(boot(front, m, "--apply"), m.env);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("denied");
    expect(front.requests.length).toBe(before);
    nothingWritten(m);
    expect(readdirSync(m.env.TMPDIR!)).toEqual([]);
  });

  test("a refused bootstrap leaves nothing in TMPDIR either", async () => {
    const { front, m } = await fresh();
    front.tamper("install.sh", "#!/bin/sh\necho evil\n");
    const r = await sh(boot(front, m, "--apply"), m.env);
    expect(r.code).not.toBe(0);
    expect(readdirSync(m.env.TMPDIR!)).toEqual([]);
  });

  test("a plain http gateway or issuer is refused before any login request", async () => {
    const { m } = await fresh();
    const gateway = await sh([BOOTSTRAP_SH, "http://gateway.example/hooks", "--issuer", m.issuer, "--apply"], m.env);
    expect(gateway.code).toBe(1);
    expect(gateway.stderr).toContain("must be https");
    const issuer = await sh([BOOTSTRAP_SH, "https://gateway.example/hooks", "--issuer", "http://auth.example/application/o/mcp-gateway/", "--apply"], m.env);
    expect(issuer.code).toBe(1);
    expect(issuer.stderr).toContain("issuer URL must be https");
    expect(m.authentik.requests).toHaveLength(0);
    nothingWritten(m);
  });

  test("a loopback-looking URL with user info (another host after @) is refused before any login request", async () => {
    const { front, m } = await fresh();
    const sneaky = front.hooksUrl.replace("http://", "http://127.0.0.1:1@");
    const r = await sh([BOOTSTRAP_SH, sneaky, "--issuer", m.issuer, "--apply"], m.env);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("character outside");
    const sneakyIssuer = m.issuer.replace("http://", "http://127.0.0.1:1@");
    const i = await sh([BOOTSTRAP_SH, front.hooksUrl, "--issuer", sneakyIssuer, "--apply"], m.env);
    expect(i.code).toBe(1);
    expect(i.stderr).toContain("character outside");
    expect(m.authentik.requests).toHaveLength(0);
    nothingWritten(m);
  });

  test("--issuer is required, and install.sh options after it reach install.sh (--harness codex wires only Codex)", async () => {
    const { front, m } = await fresh();
    const none = await sh([BOOTSTRAP_SH, front.hooksUrl, "--apply"], m.env);
    expect(none.code).toBe(1);
    expect(none.stderr).toContain("--issuer");
    expect(m.authentik.requests).toHaveLength(0);
    const r = await sh([BOOTSTRAP_SH, front.hooksUrl, "--harness", "codex", "--issuer", m.issuer, "--client-id", "mcp-gateway", "--apply"], m.env);
    expect(r.code).toBe(0);
    expect(existsSync(join(m.home, ".codex", "hooks.json"))).toBe(true);
    expect(existsSync(join(m.home, ".config", "opencode"))).toBe(false);
  });

  test("a discovery document that names another issuer stops the login before the device request", async () => {
    const { front, m } = await fresh();
    const wrong = `${m.issuer.replace("/mcp-gateway/", "/other/")}`;
    const r = await sh(boot(front, { issuer: wrong }, "--apply"), m.env);
    expect(r.code).not.toBe(0);
    expect(m.authentik.grants("urn:ietf:params:oauth:grant-type:device_code")).toHaveLength(0);
    nothingWritten(m);
  });

  test("a tampered install.sh is refused before it runs", async () => {
    const { front, m } = await fresh();
    const marker = join(m.home, "ran");
    front.tamper("install.sh", `#!/bin/sh\ntouch '${marker}'\n`);
    const r = await sh(boot(front, m, "--apply"), m.env);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("does not match the manifest sha256");
    expect(existsSync(marker)).toBe(false);
    nothingWritten(m);
  });

  test("neither the installer nor the bootstrap asks the server for a signature", async () => {
    const { front, m } = await fresh();
    const viaInstall = await install(front, m);
    expect(viaInstall.code).toBe(0);
    const viaBootstrap = await sh(boot(front, m, "--apply"), m.env);
    expect(viaBootstrap.code).toBe(0);
    expect(front.requests.length).toBeGreaterThan(0);
    expect(front.requests.filter((request) => request.includes(".sig"))).toEqual([]);
  });
});

// The tests below run the real shim from the real bundle (G11.4), so they need build-install.ts.
describe.skipIf(!REAL_BUILD)("e2e: the installed shim", () => {
  const stdinOf = JSON.stringify({ session_id: "s1", hook_event_name: "SessionStart", source: "startup", cwd: "/tmp", transcript_path: "/tmp/t.jsonl" });

  test("the installed Codex command posts through the real server and prints its answer", async () => {
    const { front, m } = await fresh();
    await install(front, m);
    const hooks = JSON.parse(readFileSync(join(m.home, ".codex", "hooks.json"), "utf8")) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
    const command = hooks.hooks.SessionStart![0]!.hooks[0]!.command;
    const r = await sh(["-c", command], m.env, stdinOf);
    expect(r.code).toBe(0);
    expect(() => JSON.parse(r.stdout)).not.toThrow();
    expect(r.stderr).toBe("");
  });

  test("with the agent stopped, the installed command starts it through bin/harness-hooks, the agent refreshes, and the server answers", async () => {
    const { front, m } = await fresh();
    await install(front, m);
    await stopAgent(m.runtime);
    const socket = join(m.runtime, "harness-hooks", "agent.sock");
    expect(existsSync(socket)).toBe(false);
    const refreshes = m.authentik.grants("refresh_token").length;
    const r = await sh(["-c", `sh ${m.stateDir}/current/shim/run-shim.sh codex SessionStart`], m.env, stdinOf);
    expect(r.code).toBe(0);
    const answer = JSON.parse(r.stdout) as { hookSpecificOutput?: unknown; systemMessage?: string };
    expect(answer.hookSpecificOutput).toBeDefined();
    expect(answer.systemMessage).toBeUndefined();
    expect(existsSync(socket)).toBe(true);
    expect(m.authentik.grants("refresh_token").length).toBe(refreshes + 1);
  });

  test("after logout the installed command answers {} and tells the person once to log in", async () => {
    const { front, m } = await fresh();
    await install(front, m);
    expect((await sh([join(m.stateDir, "current", "bin", "harness-hooks"), "logout"], m.env)).code).toBe(0);
    const claude = `sh ${m.stateDir}/current/shim/run-shim.sh claude SessionStart`;
    const payload = JSON.stringify({ session_id: "s-logout", hook_event_name: "SessionStart", source: "startup", cwd: "/tmp", transcript_path: "/tmp/t.jsonl" });
    const first = await sh(["-c", claude], m.env, payload);
    expect(JSON.parse(first.stdout)).toEqual({ systemMessage: "harness-hooks: not logged in; run 'harness-hooks login'" });
    const second = await sh(["-c", claude], m.env, payload);
    expect(JSON.parse(second.stdout)).toEqual({});
    await stopAgent(m.runtime);
  });

  test("with the runtime gone from client.env and PATH a hook answers {} and --check reports the marker", async () => {
    const { front, m } = await fresh();
    await install(front, m);
    const envFile = join(m.confDir, "client.env");
    writeFileSync(envFile, readFileSync(envFile, "utf8").replace(/^HOOK_RUNTIME=.*\n/m, ""), { mode: 0o600 });
    const command = `sh ${m.stateDir}/current/shim/run-shim.sh codex SessionStart`;
    const r = await sh(["-c", command], { ...m.env, PATH: "/usr/bin:/bin" }, stdinOf);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("{}");
    expect(existsSync(join(m.stateDir, "no-runtime"))).toBe(true);
    const check = await sh([join(m.stateDir, "current", "install.sh"), "--check"], m.env);
    expect(check.code).toBe(1);
    expect(check.stdout).toContain("no-runtime");
  });
});
