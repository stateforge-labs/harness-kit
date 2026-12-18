import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CURL_MIN_VERSION, CurlTokenSource, EnvDefault, Harness, type CurlTokenSourceName, installEnv, opencodePluginPath, parseCurlVersion, pickCurlTokenSource, renderCurlShim, renderCurlTokenFile, shimEnv } from "@stateforge-labs/harness-hooks";
import { ENG_ENV_HEADERS, claudeHooks, codexHooks, systemdUnit, type RenderOptions } from "./lib/client-config.ts";

const repo = resolve(import.meta.dir, "..");
const argv = process.argv.slice(2);
const target = argv[0];
const HookSet = { All: "all", Eng: "eng" } as const;
const Flag = { HookSet: "--hook-set", HeadersHelper: "--headers-helper", EnvHeaders: "--env-headers", Url: "--url", Socket: "--socket", Shim: "--shim", ShimDir: "--shim-dir", Apply: "--apply", NoSystemctl: "--no-systemctl", ConfigDir: "--config-dir", CodexHome: "--codex-home", UnitDir: "--unit-dir" } as const;
const KNOWN_FLAGS: ReadonlySet<string> = new Set(Object.values(Flag));
const REPEAT_REFUSED: readonly string[] = [Flag.HookSet, Flag.HeadersHelper, Flag.EnvHeaders, Flag.Url];
const FLAG_PREFIX = "--";
const ENV_HEADER_SEPARATOR = ",";
const ENV_HEADER_ASSIGN = "=";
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

for (const arg of argv) if (arg.startsWith(FLAG_PREFIX) && !KNOWN_FLAGS.has(arg)) fail(`unknown option ${arg}`);
for (const name of REPEAT_REFUSED) if (argv.filter((arg) => arg === name).length > 1) fail(`${name} given twice`);

const url = (value(Flag.Url) ?? EnvDefault.HookUrl).replace(/\/+$/, "");
try {
  new URL(url);
} catch {
  fail(`--url is not a URL: ${url}`);
}
const apply = flag(Flag.Apply);
const env = installEnv();
const ShimKind = { Auto: "auto", Curl: "curl", Ts: "ts" } as const;
const SHIM_DIR_NAME = "bin";
const SHIM_FILE_MODE = 0o755;
const TOKEN_FILE_MODE = 0o600;
const TOKEN_FILE_SUFFIX = ".header";
const STATE_DIR_NAME = "harness-hooks";
const CLAUDE_ONLY_FLAGS: readonly string[] = [Flag.HookSet, Flag.HeadersHelper, Flag.EnvHeaders];
const ENV_HEADERS_FORMAT = /^[A-Z][A-Z0-9_]*=[a-z0-9_-]{1,32}(,[A-Z][A-Z0-9_]*=[a-z0-9_-]{1,32})*$/;

for (const name of CLAUDE_ONLY_FLAGS) if (flag(name) && target !== Harness.Claude) fail(`${name} is only for the claude target`);

function curlVersion(): string | undefined {
  try {
    const r = Bun.spawnSync(["curl", "--version"], { stdout: "pipe", stderr: "ignore" });
    return r.exitCode === 0 ? parseCurlVersion(r.stdout.toString()) : undefined;
  } catch {
    return undefined;
  }
}

const hookSet = value(Flag.HookSet) ?? HookSet.All;
if (hookSet !== HookSet.All && hookSet !== HookSet.Eng) fail(`${Flag.HookSet} must be ${Object.values(HookSet).join(" or ")}: ${hookSet}`);
const eng = hookSet === HookSet.Eng;
const headersHelper = value(Flag.HeadersHelper);
const envHeaders = value(Flag.EnvHeaders);
if (eng && !headersHelper) fail(`${Flag.HookSet} ${HookSet.Eng} needs ${Flag.HeadersHelper} (the command that prints the identity headers)`);
if (eng && value(Flag.Url) === undefined) fail(`${Flag.HookSet} ${HookSet.Eng} needs an explicit ${Flag.Url} (the gateway's hooks URL)`);
if (envHeaders && !eng) fail(`${Flag.EnvHeaders} needs ${Flag.HookSet} ${HookSet.Eng}`);
if (envHeaders && !ENV_HEADERS_FORMAT.test(envHeaders)) fail(`${Flag.EnvHeaders} must be ENV=claim[,ENV=claim] (upper-case ENV, lower-case claim): ${envHeaders}`);
const envNames = envHeaders?.split(ENV_HEADER_SEPARATOR).map((pair) => pair.split(ENV_HEADER_ASSIGN)[0]!) ?? [];
if (new Set(envNames).size !== envNames.length) fail(`${Flag.EnvHeaders} names an ENV variable twice: ${envHeaders}`);

const socketPath = value(Flag.Socket);

const tokenConfigured = shimEnv().token !== "";
const tokenFloor = CURL_MIN_VERSION[CurlTokenSource.File];

function chooseShim(): { kind: "curl" | "ts"; tokenSource?: CurlTokenSourceName } {
  const wanted = value(Flag.Shim) ?? ShimKind.Auto;
  if (wanted !== ShimKind.Auto && wanted !== ShimKind.Curl && wanted !== ShimKind.Ts) return fail(`--shim must be ${Object.values(ShimKind).join(", ")}: ${wanted}`);
  if (headersHelper && socketPath) fail(`${Flag.HeadersHelper} needs the TypeScript shim, which cannot reach a socket; drop ${Flag.Socket} or ${Flag.HeadersHelper}`);
  if (headersHelper && wanted === ShimKind.Curl) fail(`--shim curl cannot run ${Flag.HeadersHelper}; use --shim ts or auto`);
  if (wanted === ShimKind.Ts || headersHelper) return socketPath ? fail(`${Flag.Socket} needs the curl shim, which is the only client that speaks to a socket`) : { kind: ShimKind.Ts };
  const version = curlVersion();
  const tokenSource = pickCurlTokenSource(version, tokenConfigured);
  if (tokenSource) return { kind: ShimKind.Curl, tokenSource };
  if (wanted === ShimKind.Curl) return fail(`--shim curl needs curl ${tokenFloor} or later on PATH (found ${version ?? "none"})`);
  return socketPath ? fail(`--socket needs curl ${tokenFloor} or later on PATH (found ${version ?? "none"})`) : { kind: ShimKind.Ts };
}

const chosen = chooseShim();
const shimKind = chosen.kind;
const tokenSource = chosen.tokenSource;
const shimDir = value(Flag.ShimDir) ??join(env.stateHome, STATE_DIR_NAME, SHIM_DIR_NAME);
const shimFile = (harness: string): string => join(shimDir, `harness-hooks-${harness}.sh`);
const tokenFile = (harness: string): string => join(shimDir, `harness-hooks-${harness}${TOKEN_FILE_SUFFIX}`);
const opts: RenderOptions = {
  url,
  repo,
  bun: process.execPath,
  ...(socketPath ? { socketPath } : {}),
  ...(shimKind === ShimKind.Curl ? { curlShimFile: shimFile } : {}),
  ...(headersHelper ? { headersHelper } : {}),
  ...(eng ? { eng, envHeaders: envHeaders ?? ENG_ENV_HEADERS } : {}),
};

function writeTokenFile(path: string, content: string): void {
  if (existsSync(path) && readFileSync(path, "utf8") === content) return void chmodSync(path, TOKEN_FILE_MODE);
  mkdirSync(shimDir, { recursive: true });
  writeFileSync(path, content, { mode: TOKEN_FILE_MODE });
  chmodSync(path, TOKEN_FILE_MODE);
  console.log(`wrote: ${path}`);
}

function writeShim(harness: string): void {
  const client = shimEnv();
  const script = renderCurlShim({
    harness,
    url,
    ...(socketPath ? { socketPath } : {}),
    ...(tokenSource ? { tokenSource } : {}),
    ...(tokenSource === CurlTokenSource.File ? { tokenFile: tokenFile(harness) } : {}),
    timeoutMs: client.timeoutMs,
    failClosed: client.failClosed,
    denyReason: client.denyReason,
  });
  const path = shimFile(harness);
  if (tokenSource === CurlTokenSource.File) writeTokenFile(tokenFile(harness), renderCurlTokenFile(client.token));
  if (existsSync(path) && readFileSync(path, "utf8") === script) return void console.log(`unchanged: ${path}`);
  mkdirSync(shimDir, { recursive: true });
  writeFileSync(path, script, { mode: SHIM_FILE_MODE });
  chmodSync(path, SHIM_FILE_MODE);
  console.log(`wrote: ${path}`);
}
const SERVICE = "service";
const OPENCODE_CONFIG_DIR = "opencode";
const PLUGIN_FILE = "harness-hooks.js";
const LEGACY_PLUGIN_FILE = "harness-hooks.ts";

async function bundlePlugin(): Promise<string> {
  const built = await Bun.build({ entrypoints: [opencodePluginPath], target: "bun", format: "esm" });
  if (!built.success || !built.outputs[0]) fail(`cannot bundle ${opencodePluginPath}: ${built.logs.join("; ")}`);
  return built.outputs[0]!.text();
}

function writeNew(path: string, content: string): void {
  if (existsSync(path)) {
    if (readFileSync(path, "utf8") === content) return void console.log(`unchanged: ${path}`);
    fail(`${path} already exists with different content; merge it by hand (this script does not overwrite it)`);
  }
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  console.log(`wrote: ${path}`);
}

switch (target) {
  case Harness.OpenCode: {
    const dir = value(Flag.ConfigDir) ??join(env.configHome, OPENCODE_CONFIG_DIR);
    const from = opencodePluginPath;
    const to = join(dir, "plugins", PLUGIN_FILE);
    if (url !== EnvDefault.HookUrl) console.error("note: the plugin reads HOOK_URL from OpenCode's environment; --url is not baked into it");
    if (!apply) {
      console.log(`would copy ${from}\n         to ${to}\n(re-run with --apply; restart OpenCode's background service so it loads the plugin)`);
      break;
    }
    const bundle = await bundlePlugin();
    if (existsSync(to) && readFileSync(to, "utf8") !== bundle) console.log(`updating ${to} (it differs from the repository copy)`);
    mkdirSync(join(dir, "plugins"), { recursive: true });
    writeFileSync(to, bundle);
    const legacy = join(dir, "plugins", LEGACY_PLUGIN_FILE);
    if (existsSync(legacy)) {
      rmSync(legacy);
      console.log(`removed: ${legacy} (replaced by ${PLUGIN_FILE})`);
    }
    console.log(`installed: ${to}`);
    break;
  }
  case Harness.Claude: {
    if (apply && shimKind === ShimKind.Ts) fail("claude settings are managed in dotfiles; merge the printed block into settings.json there (no --apply)");
    if (apply) writeShim(Harness.Claude);
    console.log(JSON.stringify(claudeHooks(opts), null, 2));
    break;
  }
  case Harness.Codex: {
    const home = value(Flag.CodexHome) ?? env.codexHome;
    const content = JSON.stringify(codexHooks(opts), null, 2) + "\n";
    if (apply && shimKind === ShimKind.Curl) writeShim(Harness.Codex);
    if (!apply) {
      console.log(content.trimEnd());
      console.error(`(would be written to ${join(home, "hooks.json")} with --apply)`);
      break;
    }
    writeNew(join(home, "hooks.json"), content);
    break;
  }
  case SERVICE: {
    const unitDir = value(Flag.UnitDir) ??join(env.configHome, "systemd", "user");
    const stateDir = join(env.stateHome, STATE_DIR_NAME);
    const unit = systemdUnit(opts, stateDir);
    if (!apply) {
      console.log(unit.trimEnd());
      console.error(`(would be written to ${join(unitDir, "harness-hooks.service")}, then enabled with systemctl --user)`);
      break;
    }
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeNew(join(unitDir, "harness-hooks.service"), unit);
    if (!flag(Flag.NoSystemctl)) {
      for (const args of [["daemon-reload"], ["enable", "--now", "harness-hooks.service"]]) {
        const r = Bun.spawnSync(["systemctl", "--user", ...args], { stdout: "inherit", stderr: "inherit" });
        if (r.exitCode !== 0) fail(`systemctl --user ${args.join(" ")} failed (exit ${r.exitCode})`);
      }
      console.log("service enabled and started");
    }
    break;
  }
  default:
    fail("usage: install.ts <opencode|claude|codex|service> [--apply] [--url <base>] [--shim auto|curl|ts] [--shim-dir <dir>] [--socket <path>] [--config-dir|--codex-home|--unit-dir <dir>] [--no-systemctl] [--hook-set all|eng] [--headers-helper <cmd>] [--env-headers <ENV=claim,...>]");
}
