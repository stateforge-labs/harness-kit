import { existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync, fsyncSync, closeSync, chmodSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { AntigravityHook } from "./names.ts";

export interface AntigravityHookHandler {
  readonly type?: "command";
  readonly command: string;
  readonly timeout?: number;
}

export interface AntigravityHookGroup {
  readonly matcher: string;
  readonly hooks: readonly AntigravityHookHandler[];
}

export interface AntigravityNamedHookSpec {
  readonly enabled?: boolean;
  readonly [AntigravityHook.SessionStart]?: readonly AntigravityHookHandler[];
  readonly [AntigravityHook.PreToolUse]?: readonly AntigravityHookGroup[];
  readonly [AntigravityHook.PostToolUse]?: readonly AntigravityHookGroup[];
  readonly [AntigravityHook.PreInvocation]?: readonly AntigravityHookHandler[];
  readonly [AntigravityHook.PostInvocation]?: readonly AntigravityHookHandler[];
  readonly [AntigravityHook.Stop]?: readonly AntigravityHookHandler[];
}

export type AntigravityMergeResult = "wrote" | "unchanged" | "differs";

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const WRITE_GROUP_OTHER = 0o022;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

const isSymlink = (file: string): boolean => {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
};

function writeAtomic(target: string, body: string, mode: number): void {
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  const temp = join(dir, `.hooks.tmp.${randomBytes(6).toString("hex")}`);
  const fd = openSync(temp, "wx", mode);
  try {
    writeSync(fd, body, null, "utf8");
    fsyncSync(fd);
  } catch (err) {
    closeSync(fd);
    rmSync(temp, { force: true });
    throw err;
  }
  closeSync(fd);
  try {
    chmodSync(temp, mode);
    renameSync(temp, target);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
}

export function antigravityHooksConfigPaths(homeDir: string, workspaceDir?: string): { readonly global: string; readonly workspace?: string } {
  return {
    global: join(homeDir, ".gemini", "config", "hooks.json"),
    ...(workspaceDir === undefined ? {} : { workspace: join(workspaceDir, ".agents", "hooks.json") }),
  };
}

export function mergeAntigravityHooksFile(file: string, hookName: string, spec: AntigravityNamedHookSpec): AntigravityMergeResult {
  if (hookName.trim() === "") return "differs";
  if (isSymlink(file)) return "differs";
  let current: Record<string, unknown> = {};
  let mode = FILE_MODE;
  if (existsSync(file)) {
    const stat = lstatSync(file);
    if (!stat.isFile()) return "differs";
    mode = stat.mode & 0o777;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return "differs";
    }
    if (!isObject(parsed)) return "differs";
    current = parsed;
  }
  if (Object.hasOwn(current, hookName)) {
    if (JSON.stringify(current[hookName]) === JSON.stringify(spec)) return "unchanged";
    return "differs";
  }
  const next = { ...current, [hookName]: spec };
  writeAtomic(file, `${JSON.stringify(next, null, 2)}\n`, mode & ~WRITE_GROUP_OTHER);
  return "wrote";
}
