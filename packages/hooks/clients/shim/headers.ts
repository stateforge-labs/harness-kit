import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ShimEnv } from "../../src/env.ts";
import {
  BASE64URL,
  BEARER_PREFIX,
  CACHE_DIR_MODE,
  CACHE_FILE_MODE,
  CACHE_FILE_SUFFIX,
  CACHE_HASH,
  CACHE_KEY_SEPARATOR,
  CACHE_NO_UID,
  CACHE_TMP_SUFFIX,
  CACHE_UNSAFE_MODE_BITS,
  DROPPED_HEADERS,
  EXIT_CODE_OK,
  EXPIRY_SKEW_MS,
  EXTRA_HEADER_PREFIX,
  HEADER_AUTHORIZATION,
  HEADER_LINE_BREAK,
  HEADER_NAME_PATTERN,
  HEADER_VALUE_PATTERN,
  HEX,
  HELPER_DRAIN_MS,
  HELPER_EVENT_DATA,
  HELPER_EVENT_ERROR,
  HELPER_EVENT_EXIT,
  HELPER_KILL_SIGNAL,
  HELPER_SHELL,
  HELPER_SHELL_FLAG,
  HELPER_STDIO_IGNORE,
  HELPER_STDIO_PIPE,
  HELPER_STDOUT_CAP_BYTES,
  JWT_EXP_CLAIM,
  JWT_PAYLOAD_INDEX,
  JWT_SEGMENTS,
  JWT_SEPARATOR,
  MS_PER_SECOND,
  SHIM_ENV_VALUE_PATTERN,
  UTF8,
} from "./headers-constants.ts";

export type HeaderMap = Record<string, string>;

export type HelperEnv = Pick<ShimEnv, "url" | "headersHelper" | "headersHelperTimeoutMs" | "headersCacheDir" | "envValues">;

type Emitter = { on(event: string, listener: (...args: never[]) => void): unknown };

interface CacheEntry {
  headers: HeaderMap;
  expiresAt: number;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function isDropped(name: string): boolean {
  const lower = name.toLowerCase();
  return DROPPED_HEADERS.has(lower) || lower.startsWith(EXTRA_HEADER_PREFIX);
}

export function validHeaders(value: unknown): HeaderMap | undefined {
  if (!isObject(value)) return undefined;
  const out: HeaderMap = {};
  const lowerNames = new Set<string>();
  for (const [name, v] of Object.entries(value)) {
    const lower = name.toLowerCase();
    if (lowerNames.has(lower)) return undefined;
    lowerNames.add(lower);
    if (isDropped(name)) continue;
    if (!HEADER_NAME_PATTERN.test(name) || typeof v !== "string" || HEADER_LINE_BREAK.test(v) || !HEADER_VALUE_PATTERN.test(v)) return undefined;
    out[name] = v;
  }
  return out;
}

function expiryOf(headers: HeaderMap): number | undefined {
  const name = Object.keys(headers).find((n) => n.toLowerCase() === HEADER_AUTHORIZATION);
  const value = name === undefined ? undefined : headers[name];
  if (value === undefined || !value.startsWith(BEARER_PREFIX)) return undefined;
  const parts = value.slice(BEARER_PREFIX.length).split(JWT_SEPARATOR);
  if (parts.length !== JWT_SEGMENTS) return undefined;
  try {
    const claims: unknown = JSON.parse(Buffer.from(parts[JWT_PAYLOAD_INDEX] ?? "", BASE64URL).toString(UTF8));
    const exp = isObject(claims) ? claims[JWT_EXP_CLAIM] : undefined;
    if (typeof exp !== "number" || !Number.isFinite(exp)) return undefined;
    return exp * MS_PER_SECOND - EXPIRY_SKEW_MS;
  } catch {
    return undefined;
  }
}

function runHelper(command: string, timeoutMs: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    const options: SpawnOptions = { detached: true, stdio: [HELPER_STDIO_IGNORE, HELPER_STDIO_PIPE, HELPER_STDIO_IGNORE] };
    const child: ChildProcess = spawn(HELPER_SHELL, [HELPER_SHELL_FLAG, command], options);
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    let drain: ReturnType<typeof setTimeout> | undefined;
    const finish = (out: string | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drain);
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, HELPER_KILL_SIGNAL);
        } catch {
          child.kill(HELPER_KILL_SIGNAL);
        }
      }
      child.stdout?.destroy();
      resolve(out);
    };
    const events = child as unknown as Emitter;
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    child.stdout?.on(HELPER_EVENT_DATA, (chunk: Buffer) => {
      size += chunk.length;
      if (size > HELPER_STDOUT_CAP_BYTES) {
        finish(undefined);
        return;
      }
      chunks.push(chunk);
    });
    events.on(HELPER_EVENT_ERROR, () => finish(undefined));
    events.on(HELPER_EVENT_EXIT, (code: number | null) => {
      if (code !== EXIT_CODE_OK) {
        finish(undefined);
        return;
      }
      drain = setTimeout(() => finish(Buffer.concat(chunks).toString(UTF8)), HELPER_DRAIN_MS);
    });
  });
}

function parseOutput(text: string | undefined): HeaderMap | undefined {
  if (text === undefined) return undefined;
  try {
    return validHeaders(JSON.parse(text));
  } catch {
    return undefined;
  }
}

const currentUid = (): number => process.getuid?.() ?? CACHE_NO_UID;

function ownedByCurrentUser(st: Stats): boolean {
  const uid = process.getuid?.();
  return uid === undefined || st.uid === uid;
}

function modeIsPrivate(st: Stats): boolean {
  return (st.mode & CACHE_UNSAFE_MODE_BITS) === 0;
}

function cacheKey(env: HelperEnv): string {
  const pairs = Object.entries(env.envValues)
    .map(([name, value]) => `${name}${CACHE_KEY_SEPARATOR}${value}`)
    .sort();
  const parts = [env.headersHelper, env.url, process.cwd(), String(currentUid()), ...pairs];
  return createHash(CACHE_HASH).update(JSON.stringify(parts)).digest(HEX);
}

async function cacheDirUsable(dir: string): Promise<boolean> {
  try {
    await mkdir(dir, { recursive: true, mode: CACHE_DIR_MODE });
    const st = await lstat(dir);
    return st.isDirectory() && ownedByCurrentUser(st) && modeIsPrivate(st);
  } catch {
    return false;
  }
}

async function forgetFile(file: string): Promise<void> {
  await rm(file, { force: true }).catch(() => undefined);
}

async function readEntry(file: string): Promise<HeaderMap | undefined> {
  try {
    const entry: unknown = JSON.parse(await readFile(file, UTF8));
    if (!isObject(entry) || typeof entry.expiresAt !== "number" || entry.expiresAt <= Date.now()) return undefined;
    return validHeaders(entry.headers);
  } catch {
    return undefined;
  }
}

async function readCache(file: string): Promise<HeaderMap | undefined> {
  let st: Stats;
  try {
    st = await lstat(file);
  } catch {
    return undefined;
  }
  if (!ownedByCurrentUser(st) || !modeIsPrivate(st)) return undefined;
  const headers = await readEntry(file);
  if (!headers) await forgetFile(file);
  return headers;
}

async function writeCache(file: string, entry: CacheEntry): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomUUID()}${CACHE_TMP_SUFFIX}`;
  try {
    await writeFile(tmp, JSON.stringify(entry), { mode: CACHE_FILE_MODE });
    await rename(tmp, file);
  } catch {
    await forgetFile(tmp);
  }
}

function cacheFile(env: HelperEnv): string {
  return join(env.headersCacheDir, `${cacheKey(env)}${CACHE_FILE_SUFFIX}`);
}

export async function forgetHelperHeaders(env: HelperEnv): Promise<void> {
  await forgetFile(cacheFile(env));
}

export async function helperHeaders(env: HelperEnv, deadline: number): Promise<HeaderMap | undefined> {
  const useCache = await cacheDirUsable(env.headersCacheDir);
  const file = cacheFile(env);
  if (useCache) {
    const cached = await readCache(file);
    if (cached) return cached;
  }
  const timeoutMs = Math.min(env.headersHelperTimeoutMs, deadline - Date.now());
  if (timeoutMs <= 0) return undefined;
  const headers = parseOutput(await runHelper(env.headersHelper, timeoutMs));
  if (!headers) return undefined;
  const expiresAt = expiryOf(headers);
  if (useCache) {
    if (expiresAt !== undefined && expiresAt > Date.now()) await writeCache(file, { headers, expiresAt });
    else await forgetFile(file);
  }
  return headers;
}

export function envClaimHeaders(env: Pick<ShimEnv, "envHeaders" | "envValues">): HeaderMap {
  const out: HeaderMap = {};
  for (const [envName, claim] of Object.entries(env.envHeaders)) {
    const value = env.envValues[envName];
    if (value !== undefined && SHIM_ENV_VALUE_PATTERN.test(value)) out[`${EXTRA_HEADER_PREFIX}${claim}`] = value;
  }
  return out;
}
