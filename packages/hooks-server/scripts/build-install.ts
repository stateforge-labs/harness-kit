import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ENG_HOOKS, HOOK_TIMEOUT_S } from "./lib/client-config.ts";
import { signAdHoc } from "./lib/sign-darwin.ts";
import { BINARY_ENTRY, BINARY_TARGETS, compileBinary, VERSION_DEFINE } from "./lib/compile-binary.ts";

// Build the install bundle that hooks-server serves under /install/: bun scripts/build-install.ts --out <dir> [--serial N] [--commit SHA] [--platforms <list>|none] [--binaries-from <dir>]
// --binaries-from takes the gzipped binaries of the chosen platforms from <dir>/bin/<platform>/ (an earlier build of each platform) instead of compiling them; CI builds one platform per job and joins them this way.
// --platforms picks the compiled binaries (default: all of linux-x64, linux-arm64, darwin-arm64, darwin-x64; comma-separated; `none` for a bundle for tests that do not run them).
// built_at is SOURCE_DATE_EPOCH, else the commit time. Two builds of one commit, serial and time give byte-equal files. The bundle is not signed: the gateway authenticates every download, and the manifest sha256 values guard against a corrupt one.

const Flag = { Out: "--out", Serial: "--serial", Commit: "--commit", Platforms: "--platforms", BinariesFrom: "--binaries-from" } as const;
const NO_PLATFORMS = "none";
const NAME = "harness-hooks";
const OWNER = "stateforge-labs";
const MANIFEST = "manifest.json";
const STATE_PLACEHOLDER = "@STATE@";
const BINARY_NAME = "harness-hooks";
const GZIP_LEVEL = 9;
const DARWIN_PREFIX = "darwin-";
const SOURCE_CONDITION = "stateforge-source";
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;

const repo = resolve(import.meta.dir, "..", "..", "..");
const kit = join(repo, "packages", "hooks-server");
const sources = {
  installSh: join(kit, "install", "install.sh"),
  runShim: join(kit, "install", "run-shim.sh"),
  wrapper: join(kit, "install", "harness-hooks"),
  agent: join(repo, "packages", "hooks", "clients", "agent", "cli.ts"),
  installHelper: join(repo, "packages", "hooks", "clients", "install", "cli.ts"),
  shim: join(repo, "packages", "hooks", "clients", "shim", "hook-shim.ts"),
  opencode: join(repo, "packages", "hooks", "clients", "opencode", "plugin.ts"),
  loader: join(repo, "packages", "hooks", "clients", "opencode", "loader.js"),
  hooksPackage: join(repo, "packages", "hooks", "package.json"),
};

const fail = (message: string): never => {
  console.error(`build-install: ${message}`);
  process.exit(2);
};

function option(name: string): string | undefined {
  const argv = process.argv.slice(2);
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const value = argv[i + 1];
  if (value === undefined || value.startsWith("--")) return fail(`${name} needs a value`);
  return value;
}

const wholeNumber = (name: string, text: string): number => (/^(0|[1-9][0-9]*)$/.test(text) ? Number(text) : fail(`${name} must be a whole number, got "${text}"`));

// Git is only a fallback: a CI image without it sets CI_COMMIT_SHA and SOURCE_DATE_EPOCH, and then this is never called.
function git(...args: string[]): string {
  try {
    const run = Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });
    return run.exitCode === 0 ? run.stdout.toString().trim() : "";
  } catch {
    return "";
  }
}

const out = option(Flag.Out) ?? fail(`usage: build-install.ts ${Flag.Out} <dir> [${Flag.Serial} N] [${Flag.Commit} SHA]`);
const serial = wholeNumber(Flag.Serial, option(Flag.Serial) ?? process.env.CI_PIPELINE_IID ?? "0");
const commit = (option(Flag.Commit) ?? process.env.CI_COMMIT_SHA ?? git("rev-parse", "HEAD")).toLowerCase();
if (!COMMIT_PATTERN.test(commit)) fail(`commit must be 40 hex characters, got "${commit}"`);
const epoch = wholeNumber("SOURCE_DATE_EPOCH", process.env.SOURCE_DATE_EPOCH ?? (git("show", "-s", "--format=%ct", commit) || fail("no build time: set SOURCE_DATE_EPOCH (CI sets it from CI_PIPELINE_CREATED_AT), or run inside a git checkout")));
const iso = (seconds: number): string => new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

const version = (JSON.parse(await readFile(sources.hooksPackage, "utf8")) as { version: string }).version;
const clientVersion = `${version}+${serial}`;
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

async function bundle(entry: string): Promise<string> {
  const result = await Bun.build({
    entrypoints: [entry],
    root: repo,
    target: "node",
    format: "esm",
    conditions: [SOURCE_CONDITION],
    define: { [VERSION_DEFINE]: JSON.stringify(clientVersion) },
  });
  if (!result.success || result.outputs.length !== 1) return fail(`bundling ${entry} failed: ${result.logs.map(String).join("; ")}`);
  return await result.outputs[0]!.text();
}

const files = new Map<string, string | Buffer>();
const platforms = new Map<string, { platform: string; unpackedSha256: string; unpackedSize: number }>();
const add = (path: string, content: string | Buffer): void => void files.set(path, content);
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Compiles the multi-call binary for one platform and returns it gzipped (level 9, no name, mtime 0: the same input gives the same bytes). */
async function compilePlatform(platform: string, target: string, scratch: string): Promise<{ gz: Buffer; unpacked: Uint8Array }> {
  const outfile = join(scratch, platform, BINARY_NAME);
  try {
    await compileBinary(target, outfile, clientVersion);
  } catch (error) {
    return fail((error as Error).message);
  }
  if (platform.startsWith(DARWIN_PREFIX)) {
    try {
      await signAdHoc(outfile);
    } catch (error) {
      return fail(`signing ${platform} failed: ${(error as Error).message}`);
    }
  }
  const unpacked = new Uint8Array(await readFile(outfile));
  return { gz: Buffer.from(Bun.gzipSync(unpacked, { level: GZIP_LEVEL })), unpacked };
}
const copy = async (path: string, source: string): Promise<void> => add(path, await readFile(source));

if (!existsSync(sources.installSh)) fail(`${sources.installSh} is missing`);
await copy("install.sh", sources.installSh);
const shimBundle = await bundle(sources.shim);
await copy("shim/run-shim.sh", sources.runShim);
add("shim/hook-shim.mjs", shimBundle);
add("opencode/harness-hooks.js", await bundle(sources.opencode));
await copy("opencode/loader.js", sources.loader);
await copy("bin/harness-hooks", sources.wrapper);
if (!existsSync(sources.agent)) fail(`${sources.agent} is missing`);
add("agent/harness-hooks.mjs", await bundle(sources.agent));
add("install/helper.mjs", await bundle(sources.installHelper));

if (!existsSync(BINARY_ENTRY)) fail(`${BINARY_ENTRY} is missing`);
const platformArg = option(Flag.Platforms);
const chosen = platformArg === undefined ? Object.keys(BINARY_TARGETS) : platformArg === NO_PLATFORMS ? [] : platformArg.split(",");
for (const name of chosen) if (!(name in BINARY_TARGETS)) fail(`${Flag.Platforms}: unknown platform "${name}" (known: ${Object.keys(BINARY_TARGETS).join(", ")}, or ${NO_PLATFORMS})`);
const binariesFrom = option(Flag.BinariesFrom);
if (binariesFrom !== undefined && resolve(binariesFrom) === resolve(out)) fail(`${Flag.BinariesFrom} must not be the ${Flag.Out} directory, which is cleared first`);
/** Reads one platform's gzipped binary from an earlier build; the manifest hashes these very bytes. */
async function prebuilt(dir: string, platform: string): Promise<{ gz: Buffer; unpacked: Uint8Array }> {
  const path = join(dir, "bin", platform, `${BINARY_NAME}.gz`);
  if (!existsSync(path)) return fail(`${Flag.BinariesFrom}: ${path} is missing`);
  const gz = await readFile(path);
  return { gz, unpacked: Bun.gunzipSync(new Uint8Array(gz)) };
}
const scratch = await mkdtemp(join(tmpdir(), "build-install-"));
const started = Date.now();
const compiled = await Promise.all(
  chosen.map(async (platform) => ({
    platform,
    ...(binariesFrom === undefined ? await compilePlatform(platform, BINARY_TARGETS[platform as keyof typeof BINARY_TARGETS], scratch) : await prebuilt(binariesFrom, platform)),
  })),
);
await rm(scratch, { recursive: true, force: true });
for (const { platform, gz, unpacked } of compiled) {
  const path = `bin/${platform}/${BINARY_NAME}.gz`;
  add(path, gz);
  platforms.set(path, { platform, unpackedSha256: sha256(unpacked), unpackedSize: unpacked.length });
}
console.log(`build-install: ${binariesFrom === undefined ? "compiled" : "took"} ${compiled.length} binaries in ${((Date.now() - started) / 1000).toFixed(1)} s`);

const codexHooks: Record<string, unknown[]> = {};
const claudeHooks: Record<string, unknown[]> = {};
for (const { event, matcher } of ENG_HOOKS) {
  const group = (handler: Record<string, unknown>) => [{ ...(matcher ? { matcher } : {}), hooks: [handler] }];
  codexHooks[event] = group({ type: "command", command: `sh ${STATE_PLACEHOLDER}/current/shim/run-shim.sh codex ${event}` });
  claudeHooks[event] = group({ type: "command", command: "sh", args: ["${CLAUDE_PLUGIN_ROOT}/shim/run-shim.sh", "claude", event], timeout: HOOK_TIMEOUT_S });
}
add("codex/hooks.json.tmpl", json({ hooks: codexHooks }));

const plugin = "claude-marketplace/harness-hooks";
add(
  "claude-marketplace/.claude-plugin/marketplace.json",
  json({
    name: NAME,
    owner: { name: OWNER },
    plugins: [{ name: NAME, source: "./harness-hooks", description: "Forwards Claude Code hook events to the harness-hooks server." }],
  }),
);
add(`${plugin}/.claude-plugin/plugin.json`, json({ name: NAME, version: clientVersion, description: "Forwards Claude Code hook events to the harness-hooks server.", author: { name: OWNER } }));
add(`${plugin}/hooks/hooks.json`, json({ hooks: claudeHooks }));
add(`${plugin}/shim/hook-shim.mjs`, shimBundle);
await copy(`${plugin}/shim/run-shim.sh`, sources.runShim);

if (existsSync(out) && readdirSync(out).length > 0 && !existsSync(join(out, MANIFEST))) fail(`${out} is not empty and holds no ${MANIFEST}; refusing to clear it`);
await rm(out, { recursive: true, force: true });
const entries: { path: string; sha256: string; size: number; platform?: string; unpacked_sha256?: string; unpacked_size?: number }[] = [];
for (const [path, content] of [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
  const target = join(out, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
  const bytes = Buffer.from(content);
  const binary = platforms.get(path);
  entries.push({
    path,
    sha256: sha256(bytes),
    size: bytes.length,
    ...(binary ? { platform: binary.platform, unpacked_sha256: binary.unpackedSha256, unpacked_size: binary.unpackedSize } : {}),
  });
}
await writeFile(
  join(out, MANIFEST),
  json({ schema: 1, name: NAME, version, serial, commit, built_at: iso(epoch), files: entries }),
);
console.log(`build-install: ${entries.length} files, ${NAME} ${clientVersion}, commit ${commit.slice(0, 12)}, into ${out}`);
