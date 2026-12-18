import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BOOTSTRAP_SH,
  REAL_BUILD,
  buildBundle,
  cleanupAll,
  filesUnder,
  install,
  makeKey,
  makeMachine,
  serialOf,
  sh,
  snapshot,
  startFront,
} from "./installer-kit.ts";

afterAll(cleanupAll);

const KEY = makeKey();
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/;

async function fresh(opts: { serial?: number; harnesses?: string[] } = {}) {
  const front = await startFront();
  const m = makeMachine(opts.harnesses);
  m.signers(KEY);
  await front.plug(buildBundle({ serial: opts.serial ?? 1, key: KEY }));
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
    expect(r.stdout).toContain("verified: harness-hooks 0.4.0 serial 1");
    expect(r.stdout).toContain("re-run with --apply");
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
    expect(r.stdout).toContain(`"path": "${m.stateDir}/current/claude-marketplace"`);
    expect(r.stdout).toContain('"harness-hooks@harness-hooks": true');
    expect(existsSync(join(m.home, ".claude"))).toBe(false);
    const env = readFileSync(join(m.confDir, "client.env"), "utf8");
    expect(env).toContain(`HOOK_URL=${front.hooksUrl}`);
    expect(env).toContain(`HOOK_HEADERS_HELPER=${m.helper} 'qa'`);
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
    expect(snapshot(m.home)).toBe(before);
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
    expect(merged.extraKnownMarketplaces["harness-hooks"]).toEqual({ source: { source: "directory", path: `${m.stateDir}/current/claude-marketplace` } });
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

  test("no file under HOME holds a JWT after an install with a helper that prints one", async () => {
    const { front, m } = await fresh();
    const r = await install(front, m, ["--apply", "--claude-config-dir", join(m.home, "agent-claude")]);
    expect(r.code).toBe(0);
    expect(r.stdout + r.stderr).not.toMatch(JWT_PATTERN);
    for (const file of filesUnder(m.home)) {
      if (file.startsWith(m.bin)) continue;
      expect(readFileSync(file).toString("latin1")).not.toMatch(JWT_PATTERN);
    }
    expect(filesUnder(m.env.TMPDIR!)).toEqual([]);
  });

  test("an install refused for one of these reasons writes nothing", async () => {
    const other = makeKey();
    const cases: Array<{ name: string; setup: (f: Awaited<ReturnType<typeof startFront>>) => Promise<void>; machine?: (m: ReturnType<typeof makeMachine>) => void; error: RegExp }> = [
      { name: "wrong key", setup: async (f) => f.plug(buildBundle({ serial: 1, key: other })), error: /signature is not valid/ },
      { name: "wrong namespace", setup: async (f) => f.plug(buildBundle({ serial: 1, key: KEY, namespace: "git" })), error: /signature is not valid/ },
      { name: "unsigned bundle", setup: async (f) => f.plug(buildBundle({ serial: 1, key: null })), error: /manifest\.json\.sig/ },
      { name: "expired manifest", setup: async (f) => f.plug(buildBundle({ serial: 1, key: KEY, days: -1 })), error: /expired/ },
      {
        name: "manifest changed after signing",
        setup: async (f) =>
          f.plug(
            buildBundle({
              serial: 1,
              key: KEY,
              afterSign: (dir) => writeFileSync(join(dir, "manifest.json"), readFileSync(join(dir, "manifest.json"), "utf8").replace('"version": "0.4.0"', '"version": "0.4.1"')),
            }),
          ),
        error: /signature is not valid/,
      },
      {
        name: "tampered file",
        setup: async (f) => {
          await f.plug(buildBundle({ serial: 1, key: KEY }));
          f.tamper("shim/hook-shim.mjs", "// evil\n");
        },
        error: /hook-shim\.mjs does not match/,
      },
      { name: "missing allowed_signers", setup: async (f) => f.plug(buildBundle({ serial: 1, key: KEY })), machine: (m) => rmSync(join(m.confDir, "allowed_signers")), error: /allowed_signers not found/ },
    ];
    for (const c of cases) {
      const front = await startFront();
      const m = makeMachine();
      m.signers(KEY);
      c.machine?.(m);
      await c.setup(front);
      const r = await install(front, m);
      expect({ name: c.name, code: r.code }).toEqual({ name: c.name, code: 1 });
      expect({ name: c.name, err: r.stderr }).toEqual({ name: c.name, err: expect.stringMatching(c.error) });
      nothingWritten(m);
    }
  });

  test("an allowed_signers with two keys accepts a bundle signed by either", async () => {
    const second = makeKey();
    for (const key of [KEY, second]) {
      const front = await startFront();
      const m = makeMachine();
      m.signers(KEY, second);
      await front.plug(buildBundle({ serial: 3, key }));
      const r = await install(front, m);
      expect(r.code).toBe(0);
      expect(serialOf(m)).toBe("3");
    }
  });

  test("a lower serial is refused unless --allow-downgrade; a higher one swaps current and hooks.json stays byte-identical; --rollback restores", async () => {
    const { front, m } = await fresh({ serial: 2 });
    await install(front, m);
    const hooksBefore = readFileSync(join(m.home, ".codex", "hooks.json"));
    await front.plug(buildBundle({ serial: 1, key: KEY }));
    const lower = await install(front, m);
    expect(lower.code).toBe(1);
    expect(lower.stderr).toContain("lower than the installed serial 2");
    expect(serialOf(m)).toBe("2");
    const forced = await install(front, m, ["--apply", "--allow-downgrade"]);
    expect(forced.code).toBe(0);
    expect(serialOf(m)).toBe("1");
    await front.plug(buildBundle({ serial: 3, key: KEY }));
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
    await front.plug(buildBundle({ serial: 2, key: KEY }));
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
    await front.plug(buildBundle({ serial: 2, key: KEY }));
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

  test("the URL must be https except on loopback, and an identity with a newline is refused", async () => {
    const { m } = await fresh();
    const plain = await sh([join(import.meta.dir, "..", "..", "install", "install.sh"), "--url", "http://gateway.example/hooks", "--helper", m.helper, "--apply"], m.env);
    expect(plain.code).toBe(1);
    expect(plain.stderr).toContain("must be https");
    const nl = await sh([join(import.meta.dir, "..", "..", "install", "install.sh"), "--url", "http://127.0.0.1:1", "--helper", m.helper, "--identity", "a\nb", "--apply"], m.env);
    expect(nl.code).toBe(1);
    expect(nl.stderr).toContain("newline");
    nothingWritten(m);
  });
});

describe("e2e: the bootstrap snippet", () => {
  test("verifies the manifest, checks install.sh against it and runs it", async () => {
    const { front, m } = await fresh();
    const r = await sh([BOOTSTRAP_SH, front.hooksUrl, "qa", "--apply"], { ...m.env, HELPER: m.helper });
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(serialOf(m)).toBe("1");
    expect(existsSync(join(m.home, ".codex", "hooks.json"))).toBe(true);
  });

  test("no JWT is left anywhere afterwards: the TMPDIR of the bootstrap is empty again, and so is HOME", async () => {
    const { front, m } = await fresh();
    const r = await sh([BOOTSTRAP_SH, front.hooksUrl, "qa", "--apply"], { ...m.env, HELPER: m.helper });
    expect(r.code).toBe(0);
    const leftovers = readdirSync(m.env.TMPDIR!);
    expect(leftovers).toEqual([]);
    for (const root of [m.env.TMPDIR!, m.home]) {
      for (const file of filesUnder(root)) expect({ file, hasJwt: JWT_PATTERN.test(readFileSync(file, "utf8")) }).toEqual({ file, hasJwt: false });
    }
  });

  test("a refused bootstrap leaves nothing in TMPDIR either", async () => {
    const { front, m } = await fresh();
    front.tamper("install.sh", "#!/bin/sh\necho evil\n");
    const r = await sh([BOOTSTRAP_SH, front.hooksUrl, "qa", "--apply"], { ...m.env, HELPER: m.helper });
    expect(r.code).not.toBe(0);
    expect(readdirSync(m.env.TMPDIR!)).toEqual([]);
  });

  test("a plain http gateway is refused before the helper runs, so the JWT is never sent in clear", async () => {
    const { m } = await fresh();
    const ran = join(m.home, "helper-ran");
    const helper = join(m.bin, "marking-helper");
    writeFileSync(helper, `#!/bin/sh\ntouch '${ran}'\necho '{"authorization":"Bearer x"}'\n`, { mode: 0o755 });
    const r = await sh([BOOTSTRAP_SH, "http://gateway.example/hooks", "qa", "--apply"], { ...m.env, HELPER: helper });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("must be https");
    expect(existsSync(ran)).toBe(false);
    nothingWritten(m);
  });

  test("a loopback-looking URL with user info (another host after @) is refused before the helper runs", async () => {
    const { front, m } = await fresh();
    const ran = join(m.home, "helper-ran");
    const helper = join(m.bin, "marking-helper");
    writeFileSync(helper, `#!/bin/sh\ntouch '${ran}'\necho '{"authorization":"Bearer x"}'\n`, { mode: 0o755 });
    const sneaky = front.hooksUrl.replace("http://", "http://127.0.0.1:1@");
    const r = await sh([BOOTSTRAP_SH, sneaky, "qa", "--apply"], { ...m.env, HELPER: helper });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("character outside");
    expect(existsSync(ran)).toBe(false);
    nothingWritten(m);
  });

  test("a helper that prints no JSON object stops it before any request", async () => {
    const { front, m } = await fresh();
    const helper = join(m.bin, "bad-helper");
    writeFileSync(helper, "#!/bin/sh\necho not-json\n", { mode: 0o755 });
    const before = front.requests.length;
    const r = await sh([BOOTSTRAP_SH, front.hooksUrl, "qa", "--apply"], { ...m.env, HELPER: helper });
    expect(r.code).not.toBe(0);
    expect(front.requests.length).toBe(before);
    nothingWritten(m);
    expect(readdirSync(m.env.TMPDIR!)).toEqual([]);
  });

  test("a tampered install.sh is refused before it runs", async () => {
    const { front, m } = await fresh();
    const marker = join(m.home, "ran");
    front.tamper("install.sh", `#!/bin/sh\ntouch '${marker}'\n`);
    const r = await sh([BOOTSTRAP_SH, front.hooksUrl, "qa", "--apply"], { ...m.env, HELPER: m.helper });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("does not match the signed manifest");
    expect(existsSync(marker)).toBe(false);
    nothingWritten(m);
  });

  test("a bundle signed with a key that is not pinned is refused before install.sh is fetched to run", async () => {
    const { front, m } = await fresh();
    await front.plug(buildBundle({ serial: 1, key: makeKey() }));
    const r = await sh([BOOTSTRAP_SH, front.hooksUrl, "qa", "--apply"], { ...m.env, HELPER: m.helper });
    expect(r.code).not.toBe(0);
    nothingWritten(m);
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
