import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { compileBinary } from "../../scripts/lib/compile-binary.ts";
import { buildBundle, temp, type Machine } from "./installer-kit.ts";

/** The compiled client binary of this machine and a bundle that serves it, for the e2e tests of install.sh on the binary path (G13). */

export const PLATFORM = `${process.platform === "darwin" ? "darwin" : "linux"}-${process.arch === "arm64" ? "arm64" : "x64"}`;
export const CLAUDE_VERSION = "2.1.353";
export const CODEX_VERSION = "0.177.4";
export const OLD_CLAUDE_VERSION = "1.0.0";
export const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

export let binary: Uint8Array<ArrayBuffer>;
/** Compiles the binary once (use as the `beforeAll` of a test file). */
export async function prepareBinary(): Promise<void> {
  const dir = temp("installer-g13-binary");
  const out = join(dir, "harness-hooks");
  await compileBinary(`bun-${PLATFORM}`, out, "0.0.0-test");
  const bytes = readFileSync(out);
  binary = new Uint8Array(bytes.length);
  binary.set(bytes);
}

/** A real bundle plus the platform binary, with the manifest.json fields the contract adds (platform, unpacked_sha256, unpacked_size). */
export function bundleWithBinary(serial: number, platform = PLATFORM, others: string[] = [], after?: (dir: string) => void): string {
  return buildBundle({
    serial,
    edit(dir) {
      const gz = Bun.gzipSync(binary, { level: 9 });
      const file = join(dir, "manifest.json");
      const manifest = JSON.parse(readFileSync(file, "utf8")) as { files: Record<string, unknown>[] };
      // `others`: more platforms with the same bytes, as the real build ships all of them
      for (const name of [platform, ...others]) {
        const path = `bin/${name}/harness-hooks.gz`;
        mkdirSync(join(dir, "bin", name), { recursive: true });
        writeFileSync(join(dir, path), gz);
        manifest.files.push({ path, sha256: sha(gz), size: gz.length, platform: name, unpacked_sha256: sha(binary), unpacked_size: binary.length });
      }
      manifest.files.sort((a, b) => ((a.path as string) < (b.path as string) ? -1 : 1));
      writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
      after?.(dir);
    },
  });
}

/** Rewrites one file of a built bundle and its manifest.json entry (sha256 and size), for a same-serial bundle whose template differs. */
export function changeBundleFile(dir: string, path: string, text: string): void {
  writeFileSync(join(dir, path), text);
  const file = join(dir, "manifest.json");
  const manifest = JSON.parse(readFileSync(file, "utf8")) as { files: Array<{ path: string; sha256: string; size: number }> };
  const entry = manifest.files.find((f) => f.path === path);
  if (entry === undefined) throw new Error(`${path} is not in the manifest`);
  entry.sha256 = sha(text);
  entry.size = Buffer.byteLength(text);
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
}

/** What the machine's harnesses report for `--version`, and the other behaviour of the stub (it logs what else it is given). */
export function setVersion(m: Machine, name: string, version: string): void {
  const file = join(m.bin, name);
  const body = readFileSync(file, "utf8").split("\n").filter((line) => !line.includes("--version")).join("\n");
  const [shebang, ...rest] = body.split("\n");
  writeFileSync(file, [shebang, `[ "\${1:-}" = --version ] && { echo "${version} (${name})"; exit 0; }`, ...rest].join("\n"));
  chmodSync(file, 0o755);
}

export const COMMANDS = ["sh", "curl", "gzip", "sha256sum", "cat", "cut", "tr", "sed", "grep", "find", "mktemp", "mkdir", "rmdir", "chmod", "cp", "mv", "rm", "ln", "readlink", "cmp", "wc", "head", "tail", "id", "uname", "dirname", "basename", "date", "sleep", "touch", "od", "kill", "env", "timeout", "sort", "ls", "printf", "true", "false", "expr", "stat"];
/** A PATH with sh, curl, gzip, a sha256 tool and coreutils, and no node or bun. */
export function bareTools(): string {
  const dir = temp("installer-g13-tools");
  for (const name of COMMANDS) {
    const found = Bun.which(name, { PATH: "/usr/bin:/bin" });
    if (found) symlinkSync(found, join(dir, name));
  }
  return dir;
}
export const noRuntime = (m: Machine): Record<string, string> => ({ ...m.env, PATH: `${m.bin}:${bareTools()}` });

