import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";

// A test bundle in the G13 shape: the real file names, tiny text bodies, and fake gzip "binaries" per platform.

export const PLATFORM_LIST = ["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64"] as const;
export const sha = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
export const MIB = 1024 * 1024;

export const TEXT_FILES: Record<string, string> = {
  "install.sh": "#!/bin/sh\necho installing\n",
  "bin/harness-hooks": "#!/bin/sh\nexec true\n",
  "agent/harness-hooks.mjs": "export const agent = 1;\n",
  "install/helper.mjs": "export const helper = 1;\n",
  "shim/run-shim.sh": "#!/bin/sh\nexec true\n",
  "shim/hook-shim.mjs": "export const shim = 1;\n",
  "opencode/harness-hooks.js": "export const plugin = 1;\n",
  "opencode/loader.js": "export const loader = 1;\n",
  "codex/hooks.json.tmpl": '{"hooks":"@STATE@"}\n',
  "claude-marketplace/.claude-plugin/marketplace.json": '{"name":"harness-hooks"}\n',
  "claude-marketplace/harness-hooks/.claude-plugin/plugin.json": '{"name":"harness-hooks"}\n',
  "claude-marketplace/harness-hooks/hooks/hooks.json": '{"hooks":{}}\n',
  "claude-marketplace/harness-hooks/shim/run-shim.sh": "#!/bin/sh\nexec true\n",
  "claude-marketplace/harness-hooks/shim/hook-shim.mjs": "export const shim = 1;\n",
};

export interface TestBinary {
  platform: string;
  /** Bytes after unpacking. */
  unpacked: Buffer;
  gz: Buffer;
}

/** A deterministic pseudo-random "binary" so it does not compress to nothing. */
export function fakeBinary(platform: string, bytes: number): TestBinary {
  const unpacked = Buffer.alloc(bytes);
  let x = platform.length * 2654435761;
  for (let i = 0; i < bytes; i += 4) {
    x = (Math.imul(x, 1664525) + 1013904223) | 0;
    unpacked.writeInt32LE(x, i);
  }
  return { platform, unpacked, gz: gzipSync(unpacked, { level: 1 }) };
}

export interface TestBundle {
  dir: string;
  binaries: Map<string, TestBinary>;
  cleanup(): void;
}

export interface BundleOptions {
  platforms?: readonly string[];
  /** Unpacked size of each binary. */
  binaryBytes?: number;
  /** Write a binary that is not gzip of anything (the size is exact), so a file larger than the in-memory cap is cheap to make. */
  rawBinaryBytes?: number;
}

export function makeNegotiateBundle(options: BundleOptions = {}): TestBundle {
  const dir = mkdtempSync(join(tmpdir(), "negotiate-bundle-"));
  const files: { path: string; sha256: string; size: number; platform?: string; unpacked_sha256?: string; unpacked_size?: number }[] = [];
  const put = (path: string, body: Uint8Array | string): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  };
  for (const [path, body] of Object.entries(TEXT_FILES)) {
    put(path, body);
    files.push({ path, sha256: sha(body), size: Buffer.byteLength(body) });
  }
  const binaries = new Map<string, TestBinary>();
  for (const platform of options.platforms ?? PLATFORM_LIST) {
    const binary = fakeBinary(platform, options.binaryBytes ?? 3 * MIB);
    const gz = options.rawBinaryBytes === undefined ? binary.gz : Buffer.alloc(options.rawBinaryBytes, platform.length);
    const path = `bin/${platform}/harness-hooks.gz`;
    put(path, gz);
    binaries.set(platform, { ...binary, gz });
    files.push({ path, sha256: sha(gz), size: gz.length, platform, unpacked_sha256: sha(binary.unpacked), unpacked_size: binary.unpacked.length });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  const manifest = { schema: 1, name: "harness-hooks", version: "0.4.0", serial: 161, commit: "0".repeat(40), built_at: "2026-12-18T00:00:00Z", files };
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return { dir, binaries, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
