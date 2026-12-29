import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { EnvDefault, Harness, installEnv } from "@stateforge-labs/harness-hooks";
import { systemdUnit } from "./lib/client-config.ts";

// The checkout installer. Since ADR 0008 the client installs (claude, codex, opencode) are done by install.sh from the install endpoint
// (or from a bundle built with scripts/build-install.ts), which wires the prebuilt harness-hooks program for every Claude and Codex event.
// What is left here is the one thing install.sh does not do: a local hooks-server user unit run from a checkout.
const repo = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const target = argv[0];
const SERVICE = "service";
const REPLACED: readonly string[] = [Harness.Claude, Harness.Codex, Harness.OpenCode, Harness.Antigravity];
const Flag = { Url: "--url", Socket: "--socket", Apply: "--apply", NoSystemctl: "--no-systemctl", UnitDir: "--unit-dir" } as const;
const KNOWN_FLAGS: ReadonlySet<string> = new Set(Object.values(Flag));
const FLAG_PREFIX = "--";
const STATE_DIR_NAME = "harness-hooks";
const flag = (name: string) => argv.includes(name);
const fail = (msg: string): never => {
  console.error(`install: ${msg}`);
  process.exit(1);
};
const value = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  return v === undefined || v.trim() === "" || v.startsWith(FLAG_PREFIX) ? fail(`${name} needs a value`) : v;
};

if (target !== undefined && REPLACED.includes(target)) {
  fail(`the ${target} install moved to install.sh, which wires the prebuilt harness-hooks command (ADR 0008): run \`install.sh --harness ${target} --apply\` from the install endpoint, or from a bundle built with scripts/build-install.ts`);
}
for (const arg of argv.slice(1)) if (arg.startsWith(FLAG_PREFIX) && !KNOWN_FLAGS.has(arg)) fail(`unknown option ${arg}`);
for (const name of [Flag.Url]) if (argv.filter((arg) => arg === name).length > 1) fail(`${name} given twice`);

const url = (value(Flag.Url) ?? EnvDefault.HookUrl).replace(/\/+$/, "");
try {
  new URL(url);
} catch {
  fail(`--url is not a URL: ${url}`);
}
const apply = flag(Flag.Apply);
const env = installEnv();

function writeNew(path: string, content: string): void {
  if (existsSync(path)) {
    if (readFileSync(path, "utf8") === content) return void console.log(`unchanged: ${path}`);
    fail(`${path} already exists with different content; merge it by hand (this script does not overwrite it)`);
  }
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  console.log(`wrote: ${path}`);
}

if (target !== SERVICE) fail("usage: install.ts service [--apply] [--url <base>] [--socket <path>] [--unit-dir <dir>] [--no-systemctl]  (claude, codex and opencode: use install.sh)");
const socketPath = value(Flag.Socket);
const unitDir = value(Flag.UnitDir) ?? join(env.configHome, "systemd", "user");
const stateDir = join(env.stateHome, STATE_DIR_NAME);
const unit = systemdUnit({ url, repo, bun: process.execPath, ...(socketPath ? { socketPath } : {}) }, stateDir);
if (!apply) {
  console.log(unit.trimEnd());
  console.error(`(would be written to ${join(unitDir, "harness-hooks.service")}, then enabled with systemctl --user)`);
} else {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeNew(join(unitDir, "harness-hooks.service"), unit);
  if (!flag(Flag.NoSystemctl)) {
    for (const args of [["daemon-reload"], ["enable", "--now", "harness-hooks.service"]]) {
      const r = Bun.spawnSync(["systemctl", "--user", ...args], { stdout: "inherit", stderr: "inherit" });
      if (r.exitCode !== 0) fail(`systemctl --user ${args.join(" ")} failed (exit ${r.exitCode})`);
    }
    console.log("service enabled and started");
  }
}
