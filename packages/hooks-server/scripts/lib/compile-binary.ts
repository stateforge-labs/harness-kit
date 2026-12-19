import { join, resolve } from "node:path";

// Compiles the multi-call binary (contract C3 of docs/plans/g13-fast-hook-client/contract.md) with the pinned Bun (CI image oven/bun:1.4.4).
// Used by build-install.ts for the four platforms and by the e2e tests for the host platform.

export const VERSION_DEFINE = "__HARNESS_HOOKS_VERSION__";
export const BINARY_TARGETS = { "linux-x64": "bun-linux-x64", "linux-arm64": "bun-linux-arm64", "darwin-arm64": "bun-darwin-arm64", "darwin-x64": "bun-darwin-x64" } as const;
export const COMPILE_FLAGS = ["--compile", "--splitting", "--bytecode", "--format", "esm", "--minify", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig"] as const;
const SOURCE_CONDITION = "stateforge-source";
const REPO = resolve(import.meta.dir, "..", "..", "..", "..");
export const BINARY_ENTRY = join(REPO, "packages", "hooks", "clients", "bin", "main.ts");

/** Compiles to `outfile` for a Bun target such as `bun-linux-x64`. Throws with the compiler's message when it fails. */
export async function compileBinary(target: string, outfile: string, clientVersion: string): Promise<void> {
  const run = Bun.spawn(
    [process.execPath, "build", BINARY_ENTRY, ...COMPILE_FLAGS, "--conditions", SOURCE_CONDITION, "--define", `${VERSION_DEFINE}=${JSON.stringify(clientVersion)}`, "--target", target, "--outfile", outfile],
    { cwd: REPO, stdout: "pipe", stderr: "pipe", env: { ...process.env, BUN_OPTIONS: "" } },
  );
  const [code, err] = await Promise.all([run.exited, new Response(run.stderr).text(), new Response(run.stdout).text()]);
  if (code !== 0) throw new Error(`compiling ${target} failed: ${err.trim()}`);
}
