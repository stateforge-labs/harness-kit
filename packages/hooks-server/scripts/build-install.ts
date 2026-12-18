import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { ENG_HOOKS, HOOK_TIMEOUT_S } from "./lib/client-config.ts";

// Build the install bundle that hooks-server serves under /install/: bun scripts/build-install.ts --out <dir> [--serial N] [--commit SHA] [--not-after-days 90]
// not_after is the build time (SOURCE_DATE_EPOCH, else the commit time) plus 90 days. Two builds of one commit, serial and time give byte-equal files. Signing is a separate step (sign-install.sh).

const Flag = { Out: "--out", Serial: "--serial", Commit: "--commit", NotAfterDays: "--not-after-days" } as const;
const NAME = "harness-hooks";
const OWNER = "stateforge-labs";
const MANIFEST = "manifest.json";
const SIGNATURE = "manifest.json.sig";
const DEFAULT_NOT_AFTER_DAYS = 90;
const SECONDS_PER_DAY = 86_400;
const STATE_PLACEHOLDER = "@STATE@";
const VERSION_DEFINE = "__HARNESS_HOOKS_VERSION__";
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;

const repo = resolve(import.meta.dir, "..", "..", "..");
const kit = join(repo, "packages", "hooks-server");
const sources = {
  installSh: join(kit, "install", "install.sh"),
  runShim: join(kit, "install", "run-shim.sh"),
  wrapper: join(kit, "install", "harness-hooks"),
  agent: join(repo, "packages", "hooks", "clients", "agent", "cli.ts"),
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

const out = option(Flag.Out) ?? fail(`usage: build-install.ts ${Flag.Out} <dir> [${Flag.Serial} N] [${Flag.Commit} SHA] [${Flag.NotAfterDays} 90]`);
const serial = wholeNumber(Flag.Serial, option(Flag.Serial) ?? process.env.CI_PIPELINE_IID ?? "0");
const commit = (option(Flag.Commit) ?? process.env.CI_COMMIT_SHA ?? git("rev-parse", "HEAD")).toLowerCase();
if (!COMMIT_PATTERN.test(commit)) fail(`commit must be 40 hex characters, got "${commit}"`);
const notAfterDays = wholeNumber(Flag.NotAfterDays, option(Flag.NotAfterDays) ?? String(DEFAULT_NOT_AFTER_DAYS));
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
    conditions: ["stateforge-source"],
    define: { [VERSION_DEFINE]: JSON.stringify(clientVersion) },
  });
  if (!result.success || result.outputs.length !== 1) return fail(`bundling ${entry} failed: ${result.logs.map(String).join("; ")}`);
  return await result.outputs[0]!.text();
}

const files = new Map<string, string | Buffer>();
const add = (path: string, content: string | Buffer): void => void files.set(path, content);
const copy = async (path: string, source: string): Promise<void> => add(path, await readFile(source));

if (!existsSync(sources.installSh)) fail(`${sources.installSh} is missing`);
await copy("install.sh", sources.installSh);
const shimBundle = await bundle(sources.shim);
await copy("shim/run-shim.sh", sources.runShim);
add("shim/hook-shim.mjs", shimBundle);
add("opencode/harness-hooks.js", await bundle(sources.opencode));
await copy("opencode/loader.js", sources.loader);
await copy("bin/harness-hooks", sources.wrapper);
// TODO(g12 merge): the agent entry comes with g12/agent; until it is merged the bundle is built without it.
if (existsSync(sources.agent)) add("agent/harness-hooks.mjs", await bundle(sources.agent));
else console.error(`build-install: warning: ${sources.agent} is missing; the bundle has no login agent`);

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
const entries: { path: string; sha256: string; size: number }[] = [];
for (const [path, content] of [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
  const target = join(out, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
  const bytes = Buffer.from(content);
  entries.push({ path, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length });
}
await writeFile(
  join(out, MANIFEST),
  json({ schema: 1, name: NAME, version, serial, commit, built_at: iso(epoch), not_after: iso(epoch + notAfterDays * SECONDS_PER_DAY), files: entries }),
);
console.log(`build-install: ${entries.length} files, ${NAME} ${clientVersion}, commit ${commit.slice(0, 12)}, into ${out} (${MANIFEST} is not signed; ${SIGNATURE} comes from sign-install.sh)`);
