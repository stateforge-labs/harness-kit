import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

// Ad-hoc code signature for the darwin binaries (no secret, no notarisation). `bun build --compile --target bun-darwin-x64` leaves
// Bun's own Developer ID signature on the file, which no longer matches the bytes (the payload was added after signing); Apple Silicon
// refuses a binary whose signature is invalid. rcodesign (apple-codesign) replaces it with one ad-hoc signature over the whole file.
// The tool is pinned to one release and checked against the sha256 below (the release's own .sha256 files, checked against the
// downloads on 2026-12-18); the build host's platform picks the asset.

export const RCODESIGN_VERSION = "0.29.0";
const RELEASE_URL = `https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign%2F${RCODESIGN_VERSION}`;
const ASSETS: Record<string, { name: string; sha256: string }> = {
  "linux-x64": { name: "x86_64-unknown-linux-musl", sha256: "dbe85cedd8ee4217b64e9a0e4c2aef92ab8bcaaa41f20bde99781ff02e600002" },
  "linux-arm64": { name: "aarch64-unknown-linux-musl", sha256: "4af92c87ddf52f5f2d1258a3b4e56c7dcb8f1b2468df744976c5f139e031961f" },
  "darwin-x64": { name: "macos-universal", sha256: "d98372d5524226ccf9dc0eda03d4e4f5826182dabb2fc3f2bd303ed9113a748d" },
  "darwin-arm64": { name: "macos-universal", sha256: "d98372d5524226ccf9dc0eda03d4e4f5826182dabb2fc3f2bd303ed9113a748d" },
};
/** A path to an rcodesign the caller trusts (an offline CI mirror); it replaces the download and the sha256 check. */
export const RCODESIGN_ENV = "HARNESS_HOOKS_RCODESIGN";
const CACHE_ENV = "HARNESS_KIT_CACHE";
const BINARY_IDENTIFIER = "harness-hooks";

const sha256 = (bytes: Uint8Array): string => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

async function run(cmd: string[]): Promise<string> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error(`${cmd.slice(0, 2).join(" ")} failed (${code}): ${err.trim()}`);
  return out;
}

/** The path of the pinned rcodesign for this host: downloaded once into the cache, the tarball checked against the pinned sha256 each time. */
let resolved: Promise<string> | undefined;
/** One resolution per build: the two darwin platforms sign in parallel. */
export const rcodesignPath = (): Promise<string> => (resolved ??= fetchRcodesign());

async function fetchRcodesign(): Promise<string> {
  const given = process.env[RCODESIGN_ENV];
  if (given) return given;
  const asset = ASSETS[`${process.platform}-${process.arch}`];
  if (!asset) throw new Error(`no pinned rcodesign for ${process.platform}-${process.arch}; set ${RCODESIGN_ENV}`);
  const base = join(process.env[CACHE_ENV] || join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "harness-kit"), `apple-codesign-${RCODESIGN_VERSION}`);
  const tarball = join(base, `${asset.name}.tar.gz`);
  const binary = join(base, asset.name, "rcodesign");
  await mkdir(base, { recursive: true });
  let bytes = (await exists(tarball)) ? new Uint8Array(await readFile(tarball)) : undefined;
  if (bytes === undefined || sha256(bytes) !== asset.sha256) {
    const url = `${RELEASE_URL}/apple-codesign-${RCODESIGN_VERSION}-${asset.name}.tar.gz`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`downloading ${url} failed: ${res.status}`);
    bytes = new Uint8Array(await res.arrayBuffer());
    if (sha256(bytes) !== asset.sha256) throw new Error(`${url} does not match the pinned sha256`);
    await writeFile(tarball, bytes);
    await rm(join(base, asset.name), { recursive: true, force: true });
  }
  if (!(await exists(binary))) {
    const scratch = await mkdtemp(join(base, "extract-"));
    await run(["tar", "-xzf", tarball, "-C", scratch, "--strip-components=1"]);
    await mkdir(join(base, asset.name), { recursive: true });
    await rename(join(scratch, "rcodesign"), binary);
    await chmod(binary, 0o755);
    await rm(scratch, { recursive: true, force: true });
  }
  return binary;
}

/** Checks the signature rcodesign reads from the file: one code directory, ad hoc, no Apple team (so no leftover Developer ID), covering every byte before the signature, which ends the file. */
export async function verifyAdHoc(tool: string, file: string): Promise<void> {
  const info = await run([tool, "print-signature-info", file]);
  const number = (key: string): number => Number(new RegExp(`^\\s*${key}: (\\d+)`, "m").exec(info)?.[1] ?? Number.NaN);
  const size = (await stat(file)).size;
  const problems: string[] = [];
  if ((info.match(/slot: CodeDirectory/g) ?? []).length !== 1) problems.push("not exactly one code directory");
  if (!/flags: CodeSignatureFlags\(ADHOC\)/.test(info)) problems.push("not an ad-hoc signature without other flags");
  if (/team_name|apple_team_id|certificate/.test(info)) problems.push("a certificate or team id is still in the signature");
  if (number("signed_entity_size") !== number("macho_signature_start_offset")) problems.push("the signature does not cover the whole file before it");
  if (number("macho_end_offset") !== size) problems.push("the signature does not end the file");
  if (problems.length > 0) throw new Error(`${file}: ${problems.join("; ")}`);
}

/** Signs the file in place, ad hoc, and verifies the result. Throws when either step fails. */
export async function signAdHoc(file: string): Promise<void> {
  const tool = await rcodesignPath();
  // `linker-signed` replaces the runtime flag Bun's signature carries: no hardened runtime, so the JIT needs no entitlement.
  await run([tool, "sign", "--binary-identifier", BINARY_IDENTIFIER, "--code-signature-flags", "linker-signed", file]);
  await verifyAdHoc(tool, file);
}
