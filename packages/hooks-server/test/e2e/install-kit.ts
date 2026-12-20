import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processEnv } from "@stateforge-labs/harness-hooks";

// Builds an install bundle into a temp dir with a test serial and returns where it is.
// The commit and time are fixed, so two kits with one serial are byte-equal.

const PACKAGE_DIR = join(import.meta.dir, "..", "..");
export const BUILD_SCRIPT = join(PACKAGE_DIR, "scripts", "build-install.ts");
export const TEST_COMMIT = "0123456789abcdef0123456789abcdef01234567";
export const TEST_EPOCH = "1797552000";

export interface InstallKit {
  dir: string;
  serial: number;
  root: string;
  cleanup(): Promise<void>;
}

export interface BuildOptions {
  serial?: number;
  commit?: string;
  epoch?: string;
  out?: string;
  /** `--platforms` of build-install.ts: `none` (the default here) leaves the compiled binaries out, which keeps the bundle small and the build fast. */
  platforms?: string;
  /** `--binaries-from` of build-install.ts: take the chosen platforms' gzipped binaries from an earlier build instead of compiling them. */
  binariesFrom?: string;
}

async function run(cmd: string[], env: Record<string, string | undefined> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, { env: { ...processEnv(), ...env }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, stdout, stderr };
}

export async function buildBundle(options: BuildOptions = {}): Promise<{ out: string; root: string }> {
  const root = await mkdtemp(join(tmpdir(), "harness-hooks-kit-"));
  const out = options.out ?? join(root, "bundle");
  const args = ["--out", out, "--serial", String(options.serial ?? 1), "--commit", options.commit ?? TEST_COMMIT, "--platforms", options.platforms ?? "none", ...(options.binariesFrom === undefined ? [] : ["--binaries-from", options.binariesFrom])];
  const built = await run([process.execPath, BUILD_SCRIPT, ...args], {
    BUN_OPTIONS: "--conditions=stateforge-source",
    SOURCE_DATE_EPOCH: options.epoch ?? TEST_EPOCH,
    CI_PIPELINE_IID: undefined,
    CI_COMMIT_SHA: undefined,
  });
  if (built.code !== 0) throw new Error(`build-install failed (${built.code}): ${built.stderr}`);
  return { out, root };
}

export async function installKit(options: BuildOptions = {}): Promise<InstallKit> {
  const { out, root } = await buildBundle(options);
  return { dir: out, serial: options.serial ?? 1, root, cleanup: () => rm(root, { recursive: true, force: true }) };
}
