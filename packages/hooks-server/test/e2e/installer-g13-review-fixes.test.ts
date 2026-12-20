import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_VERSION, CODEX_VERSION, OLD_CLAUDE_VERSION, binary, bundleWithBinary, noRuntime, prepareBinary, setVersion } from "./installer-binary-kit.ts";
import { INSTALL_SH, buildBundle, cleanupAll, makeMachine, serialOf, sh, startFront } from "./installer-kit.ts";
import { install, machineFor, stateOf, read, clientEnv, keyFile, handler, modeOf } from "./installer-g13-kit.ts";

// G13: install.sh review fixes (F4, F6, m3, m4, m5, m10), and a server without /install/manifest.txt.
// The binary is the real one (contract C3), compiled here with the build's flags for this machine's platform.

afterAll(cleanupAll);
beforeAll(prepareBinary, 120_000);

describe("e2e: install.sh review fixes (F4, F6, m3, m4, m5, m10)", () => {
  test("F4: an empty relay key file (a crash between create and write) is made again, and the key is valid and 0600", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    writeFileSync(keyFile(m), "", { mode: 0o600 });
    const r = await install(front, m);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(read(keyFile(m))).toMatch(/^[0-9a-f]{64}\n$/);
    expect(modeOf(keyFile(m))).toBe(0o600);
    expect(readdirSync(m.confDir).filter((n) => n.includes(".tmp."))).toEqual([]);
  });

  test("F4: a key that is already there is kept, byte for byte", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    const key = `${"ab".repeat(32)}\n`;
    writeFileSync(keyFile(m), key, { mode: 0o600 });
    const r = await install(front, m);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(read(keyFile(m))).toBe(key);
  });

  test("F6: a loopback URL with userinfo, a bad port or a query is not loopback, and an issuer may not carry @", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    const run = (extra: string[]) => sh([INSTALL_SH, ...extra], m.env);
    const cases: Array<[string[], string]> = [
      [["--url", "http://127.0.0.1:80x/", "--issuer", "https://issuer.example/"], "the URL must be https"],
      [["--url", "http://localhost:/", "--issuer", "https://issuer.example/"], "the URL must be https"],
      [["--url", "http://127.0.0.1.evil.example/", "--issuer", "https://issuer.example/"], "the URL must be https"],
      [["--url", front.hooksUrl, "--issuer", "http://localhost:80x/"], "--issuer must be https"],
      [["--url", front.hooksUrl, "--issuer", "http://127.0.0.1:80@evil.example/"], "characters this script does not accept"],
      [["--url", front.hooksUrl, "--issuer", "https://user@issuer.example/"], "characters this script does not accept"],
    ];
    for (const [args, message] of cases) {
      const r = await run(args);
      expect([args, r.code]).toEqual([args, 1]);
      expect(r.stderr).toContain(message);
    }
    expect(existsSync(join(m.confDir, "client.env"))).toBe(false);
  });

  test("m4: a refresh that finds the installed manifest unchanged downloads no file, only the manifest", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    front.requests.length = 0;
    const r = await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env);
    expect(r.code).toBe(0);
    const paths = front.requests.map((q) => q.split(" ")[1]!);
    expect(paths).toContain("/hooks/install/manifest.txt");
    expect(paths.filter((p) => p.startsWith("/hooks/install/") && !p.includes("manifest"))).toEqual([]);
    expect(r.stdout).toContain("version 1: unchanged");
  });

  test("m3: a same-serial re-negotiation never leaves current/bin/harness-hooks missing, and the new files arrive", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    const bin = join(stateOf(m), "current", "bin", "harness-hooks");
    setVersion(m, "claude", OLD_CLAUDE_VERSION);
    // A shell loop watches the path as fast as sh can test it.
    const watcher = Bun.spawn(["sh", "-c", `while :; do [ -e '${bin}' ] || echo missing; done`], { stdout: "pipe", stderr: "ignore" });
    let seen = "";
    void (async () => {
      for await (const chunk of watcher.stdout) seen += new TextDecoder().decode(chunk);
    })();
    const r = await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env);
    watcher.kill();
    expect(r.code).toBe(0);
    expect(seen).toBe("");
    expect(existsSync(join(stateOf(m), "current", "shim", "run-shim.sh"))).toBe(true);
    expect(readdirSync(join(stateOf(m), "versions"))).toEqual(["1"]);
  }, 60_000);

  test("m5: a rollback to a bundle that runs on the shim is refused, before anything changes, when no node or bun is on PATH", async () => {
    const front = await startFront();
    const m = makeMachine(["claude", "codex"]);
    await front.plug(buildBundle({ serial: 1 }));
    expect((await install(front, m)).code).toBe(0);
    await front.plug(bundleWithBinary(2));
    setVersion(m, "claude", CLAUDE_VERSION);
    setVersion(m, "codex", CODEX_VERSION);
    const up = await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env);
    expect({ code: up.code, serial: serialOf(m) }).toEqual({ code: 0, serial: "2" });
    // The runtime is gone from PATH now (a binary-only host).
    m.env = noRuntime(m);
    const env = clientEnv(m);
    const back = await sh([join(stateOf(m), "current", "install.sh"), "--rollback", "--apply"], m.env);
    expect(back.code).toBe(1);
    expect(back.stderr).toContain("needs node 22+ or bun");
    expect(serialOf(m)).toBe("2");
    expect(clientEnv(m)).toBe(env);
    expect(clientEnv(m)).not.toContain("HOOK_RUNTIME=\n");
  }, 60_000);

  test("m10: a render that died leaves .new.<pid> and .old.<pid>; the next render removes them (a live pid's are left)", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    const base = join(stateOf(m), "rendered", "claude-marketplace");
    const stale = [`${base}.new.2999999`, `${base}.old.2999998`];
    for (const dir of stale) {
      mkdirSync(join(dir, "harness-hooks"), { recursive: true });
      writeFileSync(join(dir, "harness-hooks", "hooks.json"), "{}\n");
    }
    const live = `${base}.new.${process.pid}`;
    mkdirSync(live);
    setVersion(m, "claude", OLD_CLAUDE_VERSION);
    expect((await sh([join(stateOf(m), "current", "install.sh"), "--refresh", "--apply"], m.env)).code).toBe(0);
    for (const dir of stale) expect(existsSync(dir)).toBe(false);
    expect(existsSync(live)).toBe(true);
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
