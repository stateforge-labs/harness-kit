import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processEnv } from "@stateforge-labs/harness-hooks";

// Builds an install bundle into a temp dir with a test serial, signs it with a fresh ed25519 key and returns where it is.
// The commit and time are fixed, so two kits with one serial are byte-equal.

const PACKAGE_DIR = join(import.meta.dir, "..", "..");
export const BUILD_SCRIPT = join(PACKAGE_DIR, "scripts", "build-install.ts");
export const SIGN_SCRIPT = join(PACKAGE_DIR, "scripts", "sign-install.sh");
export const SIGNER_PRINCIPAL = "harness-hooks-release";
export const SIGNATURE_NAMESPACE = "harness-hooks-install";
export const TEST_COMMIT = "0123456789abcdef0123456789abcdef01234567";
export const TEST_EPOCH = "1797552000";

export interface InstallKit {
  dir: string;
  allowedSigners: string;
  keyFile: string;
  serial: number;
  root: string;
  cleanup(): Promise<void>;
}

export interface BuildOptions {
  serial?: number;
  commit?: string;
  epoch?: string;
  notAfterDays?: number;
  out?: string;
}

async function run(cmd: string[], env: Record<string, string | undefined> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, { env: { ...processEnv(), ...env }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, stdout, stderr };
}

export async function buildBundle(options: BuildOptions = {}): Promise<{ out: string; root: string }> {
  const root = await mkdtemp(join(tmpdir(), "harness-hooks-kit-"));
  const out = options.out ?? join(root, "bundle");
  const args = ["--out", out, "--serial", String(options.serial ?? 1), "--commit", options.commit ?? TEST_COMMIT];
  if (options.notAfterDays !== undefined) args.push("--not-after-days", String(options.notAfterDays));
  const built = await run([process.execPath, BUILD_SCRIPT, ...args], {
    BUN_OPTIONS: "--conditions=stateforge-source",
    SOURCE_DATE_EPOCH: options.epoch ?? TEST_EPOCH,
    CI_PIPELINE_IID: undefined,
    CI_COMMIT_SHA: undefined,
  });
  if (built.code !== 0) throw new Error(`build-install failed (${built.code}): ${built.stderr}`);
  return { out, root };
}

export async function makeKey(root: string, name = "key"): Promise<{ keyFile: string; publicKey: string }> {
  const keyFile = join(root, name);
  const made = await run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "harness-hooks-test", "-f", keyFile]);
  if (made.code !== 0) throw new Error(`ssh-keygen failed: ${made.stderr}`);
  return { keyFile, publicKey: (await Bun.file(`${keyFile}.pub`).text()).trim() };
}

export async function signBundle(dir: string, keyFile: string): Promise<void> {
  const signed = await run(["sh", SIGN_SCRIPT, dir, keyFile]);
  if (signed.code !== 0) throw new Error(`sign-install failed (${signed.code}): ${signed.stderr}`);
}

export async function installKit(options: BuildOptions = {}): Promise<InstallKit> {
  const { out, root } = await buildBundle(options);
  const { keyFile, publicKey } = await makeKey(root);
  await signBundle(out, keyFile);
  const allowedSigners = join(root, "allowed_signers");
  await writeFile(allowedSigners, `${SIGNER_PRINCIPAL} ${publicKey}\n`);
  return { dir: out, allowedSigners, keyFile, serial: options.serial ?? 1, root, cleanup: () => rm(root, { recursive: true, force: true }) };
}
