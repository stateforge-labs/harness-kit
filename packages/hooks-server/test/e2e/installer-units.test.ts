import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PLATFORM, bareTools, bundleWithBinary, prepareBinary, setVersion, CLAUDE_VERSION, CODEX_VERSION } from "./installer-binary-kit.ts";
import { INSTALL_SH, PROC_TABLE_SH, cleanupAll, install, makeMachine, procNet, sh, snapshot, startFront, stopAgent, temp, type Front, type Machine } from "./installer-kit.ts";

// G13 contract C10: install.sh puts the agent behind systemd user sockets (Linux) or a launchd agent (macOS) on the binary path, keeps
// them in step with the bundle on refresh, reports them in --check and removes them with --uninstall. CI-able: `systemctl`, `loginctl`
// and `launchctl` are stubs on PATH that record their argv and the state of the machine at the call. The live run against the real
// `systemctl --user` is installer-units-live.test.ts.

afterAll(cleanupAll);
// Every machine of this file uses the same relay port: the agent a test left running must be gone before the next test installs, or the
// installer rightly finds the port held by another process.
const machines: Machine[] = [];
afterEach(async () => {
  for (const m of machines.splice(0)) await stopAgent(m.runtime);
});
beforeAll(prepareBinary, 120_000);

const PORT = 43111;
const NEW_PORT = 43222;
const PREFIX = "harness-hooks";
const AGENT_SOCKET = `${PREFIX}-agent.socket`;
const RELAY_SOCKET = `${PREFIX}-relay.socket`;
const AGENT_SERVICE = `${PREFIX}-agent.service`;
const WARM_SERVICE = `${PREFIX}-warm.service`;
const LABEL = "dev.harness-hooks.agent";
const FILE_MODE = 0o600;

const SYSTEMCTL_STUB = `#!/bin/sh
${PROC_TABLE_SH}d=$(dirname "$0")
ud=\${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
echo "systemctl $* | files=$(ls "$ud" 2>/dev/null | tr '\\n' ' ')| agent=$([ -S "$XDG_RUNTIME_DIR/harness-hooks/agent.sock" ] && echo up || echo down)" >> "$d/units.log"
[ -e "$d/systemctl.down" ] && exit 1
[ "$1" = --user ] || exit 1
case $2 in
  show-environment) echo "HOME=$HOME" ;;
  is-active) if [ -e "$d/inactive" ]; then echo inactive; exit 3; fi; echo active ;;
  daemon-reload) [ -e "$d/fail-$2" ] && exit 1 ;;
  enable) [ -e "$d/fail-$2" ] && exit 1; table on ;;
  stop | disable) case "$*" in *.socket*) table off ;; esac ;;
esac
exit 0
`;
const LOGINCTL_STUB = `#!/bin/sh
d=$(dirname "$0")
echo "loginctl $*" >> "$d/units.log"
if [ -e "$d/linger-no" ]; then echo Linger=no; else echo Linger=yes; fi
`;
const LAUNCHCTL_STUB = `#!/bin/sh
d=$(dirname "$0")
echo "launchctl $* | plist=$([ -f "$HOME/Library/LaunchAgents/${LABEL}.plist" ] && echo present || echo absent)" >> "$d/units.log"
[ -e "$d/launchctl.down" ] && exit 1
exit 0
`;

function stub(m: Machine, name: string, body: string): void {
  writeFileSync(join(m.bin, name), body);
  chmodSync(join(m.bin, name), 0o755);
}
const mark = (m: Machine, name: string, on = true): void => (on ? writeFileSync(join(m.bin, name), "") : rmSync(join(m.bin, name), { force: true }));
const log = (m: Machine): string[] => (existsSync(join(m.bin, "units.log")) ? readFileSync(join(m.bin, "units.log"), "utf8").trim().split("\n").filter(Boolean) : []);
const argv = (line: string): string => line.split(" | ")[0]!;
const calls = (m: Machine): string[] => log(m).map(argv);
/** The calls that change something: detection (`show-environment`) and the state checks (`is-active`) are left out. */
const mutating = (m: Machine): string[] => calls(m).filter((c) => c.startsWith("systemctl") && !c.includes("show-environment") && !c.includes("is-active"));
const clearLog = (m: Machine): void => writeFileSync(join(m.bin, "units.log"), "");
const unitDir = (m: Machine): string => join(m.home, ".config", "systemd", "user");
const read = (path: string): string => readFileSync(path, "utf8");
const modeOf = (path: string): number => statSync(path).mode & 0o777;
const stateBin = (m: Machine): string => join(m.stateDir, "current", "bin", "harness-hooks");
const clientEnvFile = (m: Machine): string => join(m.confDir, "client.env");
const checkRun = (m: Machine): Promise<{ code: number; stdout: string; stderr: string }> => sh([join(m.stateDir, "current", "install.sh"), "--check"], m.env);
const refresh = (m: Machine): Promise<{ code: number; stdout: string; stderr: string }> => sh([join(m.stateDir, "current", "install.sh"), "--refresh", "--apply"], m.env);
const uninstall = (m: Machine, extra: string[] = []) => sh([join(m.stateDir, "current", "install.sh"), "--uninstall", ...extra], m.env);

/** The exact units for a state dir, binary and relay port (the contract's C10, as written by `units-render`). */
const expectedUnits = (m: Machine, port: number | undefined): Record<string, string> => {
  const socket = (description: string, listen: string, extra: string[]) =>
    ["[Unit]", `Description=${description}`, "", "[Socket]", `ListenStream=${listen}`, ...extra, `Service=${AGENT_SERVICE}`, "", "[Install]", "WantedBy=sockets.target", ""].join("\n");
  const units: Record<string, string> = {
    [AGENT_SOCKET]: socket("harness-hooks agent socket", "%t/harness-hooks/agent.sock", ["SocketMode=0600", "DirectoryMode=0700", "FileDescriptorName=agent"]),
    [AGENT_SERVICE]: ["[Unit]", "Description=harness-hooks agent (holds the login, relays hooks)", "", "[Service]", `ExecStart=${stateBin(m)} agent`, ""].join("\n"),
    [WARM_SERVICE]: ["[Unit]", "Description=harness-hooks: wake the agent at start-up when it was used lately", "After=sockets.target", "", "[Service]", "Type=oneshot", `ExecStart=${stateBin(m)} warm`, "", "[Install]", "WantedBy=default.target", ""].join("\n"),
  };
  if (port !== undefined) units[RELAY_SOCKET] = socket("harness-hooks relay socket (loopback)", `127.0.0.1:${port}`, ["FileDescriptorName=relay"]);
  return units;
};

async function machineFor(front: Front, platform = PLATFORM, withStubs = true): Promise<Machine> {
  const m = makeMachine(["claude", "codex"]);
  setVersion(m, "claude", CLAUDE_VERSION);
  setVersion(m, "codex", CODEX_VERSION);
  await front.plug(bundleWithBinary(1, platform));
  if (withStubs) {
    stub(m, "systemctl", SYSTEMCTL_STUB);
    stub(m, "loginctl", LOGINCTL_STUB);
    stub(m, "launchctl", LAUNCHCTL_STUB);
  }
  procNet(m);
  writeFileSync(clientEnvFile(m), `HOOK_RELAY_PORT=${PORT}\n`, { mode: FILE_MODE });
  machines.push(m);
  return m;
}

describe("e2e: install.sh socket units on Linux, with a stub systemctl (C10)", () => {
  test("a first install writes the three units 0600 with the exact contents, then daemon-reload and enable --now", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    const r = await install(front, m);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    const want = expectedUnits(m, PORT);
    expect(readdirSync(unitDir(m)).sort()).toEqual(Object.keys(want).sort());
    for (const [name, body] of Object.entries(want)) {
      expect(read(join(unitDir(m), name))).toBe(body);
      expect(modeOf(join(unitDir(m), name))).toBe(FILE_MODE);
    }
    // detection for the query, detection for the units, the units, then the check that the relay unit holds the port (F1)
    expect(calls(m).filter((c) => c.startsWith("systemctl"))).toEqual([
      "systemctl --user show-environment",
      "systemctl --user show-environment",
      "systemctl --user daemon-reload",
      `systemctl --user enable --now ${AGENT_SOCKET} ${RELAY_SOCKET}`,
      `systemctl --user enable ${WARM_SERVICE}`,
      `systemctl --user is-active --quiet ${RELAY_SOCKET}`,
    ]);
    expect(calls(m).some((c) => c.startsWith("loginctl show-user"))).toBe(true);
    expect(r.stdout).toContain("units: systemd sockets enabled");
    expect(r.stdout).not.toContain("only while you have a session");
  });

  test("order: the on-demand agent is stopped, then the files are written, then daemon-reload, then enable --now", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    mark(m, "systemctl.down");
    const first = await install(front, m);
    expect(first.code).toBe(0);
    expect(existsSync(unitDir(m))).toBe(false);
    const sock = join(m.runtime, "harness-hooks", "agent.sock");
    expect(existsSync(sock)).toBe(true);
    mark(m, "systemctl.down", false);
    clearLog(m);
    const r = await refresh(m);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    const lines = log(m).filter((l) => l.startsWith("systemctl"));
    expect(lines.map(argv).filter((c) => !c.includes("show-environment") && !c.includes("is-active"))).toEqual(["systemctl --user daemon-reload", `systemctl --user enable --now ${AGENT_SOCKET} ${RELAY_SOCKET}`, `systemctl --user enable ${WARM_SERVICE}`]);
    const reload = lines.find((l) => l.includes("daemon-reload"))!;
    expect(reload).toContain(`files=${[AGENT_SERVICE, AGENT_SOCKET, RELAY_SOCKET, WARM_SERVICE].join(" ")} `);
    expect(reload).toContain("agent=down");
    expect(existsSync(sock)).toBe(false);
  }, 60_000);

  test("the server's `activation none` (or no line) keeps the on-demand start, with no systemctl call; an unknown word makes the manifest invalid", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    front.activation = "none";
    const r = await install(front, m);
    expect(r.code).toBe(0);
    // The forced `none` leaves `http` hooks without a unit that holds the port: the installer asks again without a manager (F1).
    expect(r.stderr).toContain("the Claude tool hooks cannot use http: no user manager holds the relay port");
    expect(existsSync(unitDir(m))).toBe(false);
    expect(calls(m).filter((c) => !c.endsWith("show-environment"))).toEqual([]);
    const m2 = await machineFor(front);
    front.activation = "bogus" as "none";
    const bad = await install(front, m2);
    expect(bad.code).not.toBe(0);
    expect(bad.stderr).toContain("activation is not accepted");
    expect(existsSync(m2.stateDir)).toBe(false);
  }, 60_000);

  test("on the shim path (a platform without a binary) there are no units and no calls", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    stub(m, "uname", '#!/bin/sh\n[ "${1:-}" = -m ] && echo vax || echo Plan9\n');
    const r = await install(front, m);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(existsSync(unitDir(m))).toBe(false);
    expect(log(m)).toEqual([]);
  });

  test("with `systemctl --user` failing: no units, the on-demand start stays and the agent runs", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    mark(m, "systemctl.down");
    const r = await install(front, m);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(existsSync(unitDir(m))).toBe(false);
    expect(calls(m)).toEqual(["systemctl --user show-environment"]);
    expect(existsSync(join(m.runtime, "harness-hooks", "agent.sock"))).toBe(true);
    const check = await checkRun(m);
    expect(check.code).toBe(0);
    expect(check.stdout).toContain("note: activation: on demand");
  });

  test("with no systemctl on PATH: no units, on demand", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    rmSync(join(m.bin, "systemctl"));
    m.env = { ...m.env, PATH: `${m.bin}:${bareTools()}` };
    const r = await install(front, m);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(existsSync(unitDir(m))).toBe(false);
  });

  test("a failing daemon-reload leaves no units behind and the install still succeeds", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    mark(m, "fail-daemon-reload");
    const r = await install(front, m);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("could not enable the systemd units");
    expect(readdirSync(unitDir(m))).toEqual([]);
  });

  test("a refresh with a new port re-renders, stops the sockets and service, reloads and enables; an unchanged refresh calls nothing", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    clearLog(m);
    expect((await refresh(m)).code).toBe(0);
    expect(mutating(m)).toEqual([]);
    writeFileSync(clientEnvFile(m), read(clientEnvFile(m)).replace(`HOOK_RELAY_PORT=${PORT}`, `HOOK_RELAY_PORT=${NEW_PORT}`));
    const r = await refresh(m);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(mutating(m)).toEqual([
      `systemctl --user stop ${AGENT_SERVICE}`,
      `systemctl --user stop ${AGENT_SOCKET} ${RELAY_SOCKET} ${AGENT_SERVICE}`,
      "systemctl --user daemon-reload",
      `systemctl --user enable --now ${AGENT_SOCKET} ${RELAY_SOCKET}`,
      `systemctl --user enable ${WARM_SERVICE}`,
    ]);
    expect(read(join(unitDir(m), RELAY_SOCKET))).toBe(expectedUnits(m, NEW_PORT)[RELAY_SOCKET]!);
    clearLog(m);
    expect((await refresh(m)).code).toBe(0);
    expect(mutating(m)).toEqual([]);
  }, 90_000);

  test("--check reports the units and whether the sockets are active; without linger it says the agent runs only during a session", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    mark(m, "linger-no");
    const r = await install(front, m);
    expect(r.code).toBe(0);
    expect(r.stdout.split("\n").filter((l) => l.includes("only while you have a session"))).toHaveLength(1);
    const ok = await checkRun(m);
    expect({ code: ok.code, stderr: ok.stderr }).toEqual({ code: 0, stderr: "" });
    expect(ok.stdout).toContain("ok: activation: systemd units match this install");
    expect(ok.stdout).toContain(`ok: socket ${AGENT_SOCKET} is active`);
    expect(ok.stdout).toContain(`ok: socket ${RELAY_SOCKET} is active`);
    expect(ok.stdout).toContain("note: systemd: linger is off, so the agent runs only while you have a session");
    mark(m, "inactive");
    const bad = await checkRun(m);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain(`FAIL: socket ${AGENT_SOCKET} is not active`);
    mark(m, "inactive", false);
    writeFileSync(join(unitDir(m), AGENT_SERVICE), "[Service]\nExecStart=/bin/true\n");
    const differs = await checkRun(m);
    expect(differs.code).toBe(1);
    expect(differs.stdout).toContain("FAIL: systemd units are missing or differ");
  }, 60_000);
});

describe("e2e: units that the render leaves out are disabled (m7)", () => {
  test("a relay socket that is no longer rendered (its new port is held by another uid) is disabled before its file goes; the warm unit stays enabled", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    clearLog(m);
    // a listener of another uid on the new port; the stub appends it to every table it writes
    writeFileSync(join(m.env.HOOK_PROC_NET_DIR!, "extra"), `   1: 0100007F:${NEW_PORT.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A 00000000:00000000 00:00000000 00000000 12345        0 1 1 0 100 0 0 10 0\n`);
    writeFileSync(clientEnvFile(m), read(clientEnvFile(m)).replace(`HOOK_RELAY_PORT=${PORT}`, `HOOK_RELAY_PORT=${NEW_PORT}`));
    expect((await refresh(m)).code).toBe(0);
    expect(mutating(m)).toContain(`systemctl --user disable --now ${RELAY_SOCKET}`);
    expect(existsSync(join(unitDir(m), RELAY_SOCKET))).toBe(false);
    expect(existsSync(join(unitDir(m), WARM_SERVICE))).toBe(true);
    expect(mutating(m)).not.toContain(`systemctl --user disable --now ${WARM_SERVICE}`);
  }, 90_000);
});

describe("e2e: a unit whose file is gone but whose wants link is left (m5)", () => {
  test("--uninstall still disables it, one call for that name", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    rmSync(join(unitDir(m), WARM_SERVICE));
    mkdirSync(join(unitDir(m), "default.target.wants"), { recursive: true });
    symlinkSync(join(unitDir(m), WARM_SERVICE), join(unitDir(m), "default.target.wants", WARM_SERVICE));
    clearLog(m);
    expect((await uninstall(m, ["--apply"])).code).toBe(0);
    expect(mutating(m)).toContain(`systemctl --user disable --now ${WARM_SERVICE}`);
  }, 90_000);

  test("a relative XDG_STATE_HOME is ignored: --uninstall removes nothing relative to the working directory", async () => {
    const front = await startFront();
    const m = await machineFor(front);
    expect((await install(front, m)).code).toBe(0);
    const cwd = temp("rel-state");
    mkdirSync(join(cwd, "rel", "harness-hooks"), { recursive: true });
    writeFileSync(join(cwd, "rel", "harness-hooks", "last-hook"), "1\n");
    const p = Bun.spawn(["sh", join(m.stateDir, "current", "install.sh"), "--uninstall", "--apply"], { cwd, env: { ...m.env, XDG_STATE_HOME: "rel" }, stdout: "pipe", stderr: "pipe" });
    await p.exited;
    expect(existsSync(join(cwd, "rel", "harness-hooks", "last-hook"))).toBe(true);
  }, 90_000);
});

describe("e2e: install.sh --uninstall (C10)", () => {
  async function installed(front: Front): Promise<{ m: Machine; claudeDir: string; settings: string }> {
    const m = await machineFor(front);
    const claudeDir = join(m.home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    const settings = join(claudeDir, "settings.json");
    writeFileSync(settings, '{ "theme": "dark" }\n');
    const r = await install(front, m, ["--apply", "--claude-config-dir", claudeDir]);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    return { m, claudeDir, settings };
  }

  test("a dry run changes nothing and lists what it would do", async () => {
    const front = await startFront();
    const { m } = await installed(front);
    clearLog(m);
    const before = snapshot(m.home);
    const r = await uninstall(m);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(snapshot(m.home)).toBe(before);
    expect(log(m)).toEqual([]);
    for (const word of ["would run: harness-hooks logout", "units: would stop and remove", "codex: would remove", "claude: would remove", "state: would remove", "client.env: would remove", "relay.key: would remove", "re-run with --apply"]) expect(r.stdout).toContain(word);
  });

  test("--apply removes the units, what install.sh wrote and the state, is idempotent, and needs no root", async () => {
    const front = await startFront();
    const { m, settings } = await installed(front);
    // what the agent and the start-up unit leave in the state directory
    const stateDir = join(m.env.XDG_STATE_HOME ?? join(m.home, ".local", "state"), "harness-hooks");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    for (const name of ["last-hook", "login-needed"]) writeFileSync(join(stateDir, name), "1797552000\n", { mode: FILE_MODE });
    clearLog(m);
    const r = await uninstall(m, ["--apply"]);
    expect(existsSync(stateDir)).toBe(false);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(calls(m).filter((c) => c.startsWith("systemctl"))).toEqual([
      "systemctl --user show-environment",
      `systemctl --user disable --now ${AGENT_SOCKET}`,
      `systemctl --user disable --now ${RELAY_SOCKET}`,
      `systemctl --user disable --now ${WARM_SERVICE}`,
      `systemctl --user stop ${AGENT_SERVICE}`,
      "systemctl --user daemon-reload",
      `systemctl --user reset-failed ${AGENT_SOCKET} ${RELAY_SOCKET} ${AGENT_SERVICE} ${WARM_SERVICE}`,
    ]);
    expect(readdirSync(unitDir(m))).toEqual([]);
    expect(existsSync(m.stateDir)).toBe(false);
    expect(existsSync(clientEnvFile(m))).toBe(false);
    expect(existsSync(join(m.confDir, "relay.key"))).toBe(false);
    expect(existsSync(join(m.home, ".codex", "hooks.json"))).toBe(false);
    expect(existsSync(join(m.home, ".local", "bin", "harness-hooks"))).toBe(false);
    expect(JSON.parse(read(settings))).toEqual({ theme: "dark" });
    expect(existsSync(join(m.runtime, "harness-hooks", "agent.sock"))).toBe(false);
    clearLog(m);
    const again = await sh([INSTALL_SH, "--uninstall", "--apply"], m.env);
    expect({ code: again.code, stderr: again.stderr }).toEqual({ code: 0, stderr: "" });
    expect(again.stdout).toContain("nothing to uninstall");
    expect(log(m)).toEqual([]);
  }, 60_000);

  test("wiring that is not exactly what install.sh wrote is left and named", async () => {
    const front = await startFront();
    const { m, settings } = await installed(front);
    const codex = join(m.home, ".codex", "hooks.json");
    writeFileSync(codex, `${read(codex)}\n`);
    const doc = JSON.parse(read(settings)) as { enabledPlugins: Record<string, boolean> };
    doc.enabledPlugins["other@elsewhere"] = true;
    writeFileSync(settings, JSON.stringify({ ...doc, theme: "dark" }));
    const r = await uninstall(m, ["--apply"]);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(existsSync(codex)).toBe(true);
    expect(r.stdout).toContain(`codex: ${codex} is not what install.sh wrote and is left alone`);
    expect(JSON.parse(read(settings))).toEqual({ theme: "dark", enabledPlugins: { "other@elsewhere": true } });
    expect(existsSync(m.stateDir)).toBe(false);
  }, 60_000);

  test("a settings entry that differs from what install.sh wrote is left alone", async () => {
    const front = await startFront();
    const { m, settings } = await installed(front);
    const doc = JSON.parse(read(settings)) as { extraKnownMarketplaces: Record<string, { source: { path: string } }> };
    doc.extraKnownMarketplaces["harness-hooks"]!.source.path = "/somewhere/else";
    writeFileSync(settings, JSON.stringify(doc));
    const r = await uninstall(m, ["--apply"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("are not exactly what install.sh wrote and are left alone");
    expect(JSON.parse(read(settings)).extraKnownMarketplaces["harness-hooks"].source.path).toBe("/somewhere/else");
  }, 60_000);
});

describe("e2e: macOS keeps the on-demand start; the launchd renderer is ready (C10, owner decision)", () => {
  const arch = Bun.spawnSync(["uname", "-m"]).stdout.toString().trim();
  const darwin = `darwin-${arch === "aarch64" || arch === "arm64" ? "arm64" : "x64"}`;
  async function macFor(front: Front): Promise<Machine> {
    const m = await machineFor(front, darwin);
    // The Linux binary stands in for the macOS one: it only has to run here.
    stub(m, "uname", `#!/bin/sh\ncase \${1:-} in -m) echo ${arch} ;; *) echo Darwin ;; esac\n`);
    return m;
  }
  const plistPath = (m: Machine): string => join(m.home, "Library", "LaunchAgents", `${LABEL}.plist`);
  const socketPath = (m: Machine): string => join(m.runtime, "harness-hooks", "agent.sock");
  const expectedPlist = (m: Machine, port: number): string =>
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      "<dict>",
      "  <key>Label</key>",
      `  <string>${LABEL}</string>`,
      "  <key>ProgramArguments</key>",
      "  <array>",
      `    <string>${stateBin(m)}</string>`,
      "    <string>agent</string>",
      "  </array>",
      "  <key>Sockets</key>",
      "  <dict>",
      "    <key>Agent</key>",
      "    <dict>",
      "      <key>SockPathName</key>",
      `      <string>${socketPath(m)}</string>`,
      "      <key>SockPathMode</key>",
      "      <integer>384</integer>",
      "    </dict>",
      "    <key>Relay</key>",
      "    <dict>",
      "      <key>SockNodeName</key>",
      "      <string>127.0.0.1</string>",
      "      <key>SockServiceName</key>",
      `      <string>${port}</string>`,
      "    </dict>",
      "  </dict>",
      "</dict>",
      "</plist>",
      "",
    ].join("\n");
  const uid = process.getuid?.() ?? 0;
  const render = (m: Machine, out: string) => Bun.spawnSync([stateBin(m), "install-helper", "launchd-render", stateBin(m), String(PORT), socketPath(m), out]);

  test("install and refresh on darwin render nothing and call no launchctl", async () => {
    const front = await startFront();
    const m = await macFor(front);
    const r = await install(front, m);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(existsSync(plistPath(m))).toBe(false);
    expect(existsSync(unitDir(m))).toBe(false);
    expect(log(m)).toEqual([]);
    expect((await refresh(m)).code).toBe(0);
    expect(log(m)).toEqual([]);
    const check = await checkRun(m);
    expect({ code: check.code, stderr: check.stderr }).toEqual({ code: 0, stderr: "" });
    expect(check.stdout).toContain("note: activation: on demand");
    expect(log(m)).toEqual([]);
  }, 90_000);

  test("launchd-render writes the exact plist, 0600, well-formed, with no RunAtLoad and no KeepAlive", async () => {
    const front = await startFront();
    const m = await macFor(front);
    expect((await install(front, m)).code).toBe(0);
    const out = join(m.home, "agent.plist");
    expect(render(m, out).exitCode).toBe(0);
    expect(read(out)).toBe(expectedPlist(m, PORT));
    expect(modeOf(out)).toBe(FILE_MODE);
    expect(read(out)).not.toContain("RunAtLoad");
    expect(read(out)).not.toContain("KeepAlive");
    const python = Bun.which("python3");
    if (python) {
      const parsed = Bun.spawnSync([python, "-I", "-c", "import plistlib,sys,json; print(json.dumps(plistlib.load(open(sys.argv[1],'rb'))))", out]);
      expect(parsed.exitCode).toBe(0);
      expect(JSON.parse(parsed.stdout.toString())).toEqual({
        Label: LABEL,
        ProgramArguments: [stateBin(m), "agent"],
        Sockets: { Agent: { SockPathName: socketPath(m), SockPathMode: 384 }, Relay: { SockNodeName: "127.0.0.1", SockServiceName: String(PORT) } },
      });
    }
  }, 60_000);

  test("--uninstall still boots out and removes a plist at the expected path", async () => {
    const front = await startFront();
    const m = await macFor(front);
    expect((await install(front, m)).code).toBe(0);
    mkdirSync(join(m.home, "Library", "LaunchAgents"), { recursive: true });
    expect(render(m, plistPath(m)).exitCode).toBe(0);
    clearLog(m);
    const r = await uninstall(m, ["--apply"]);
    expect({ code: r.code, stderr: r.stderr }).toEqual({ code: 0, stderr: "" });
    expect(calls(m)).toEqual([`launchctl print gui/${uid}`, `launchctl bootout gui/${uid}/${LABEL}`]);
    expect(existsSync(plistPath(m))).toBe(false);
    expect(existsSync(m.stateDir)).toBe(false);
  }, 60_000);
});
