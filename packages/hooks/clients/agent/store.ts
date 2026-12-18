import { emitter } from "./emitter.ts";
import { spawn } from "node:child_process";
import { chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { EnvVar, processEnv, testSeams, type EnvSource } from "../../src/env.ts";
import { configDir } from "./settings.ts";

const SERVICE = "harness-hooks";
const FILE_NAME = "refresh-token";
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const GROUP_OTHER_BITS = 0o077;
const GROUP_OTHER_WRITE = 0o022;
const TOOL_TIMEOUT_MS = 5000;

export class StoreError extends Error {}

export interface Stored {
  issuer: string;
  client_id: string;
  refresh_token: string;
}

export type StoreKind = "keyring" | "file";

export interface TokenStore {
  load(issuer: string): Promise<Stored | undefined>;
  /** Stores in the keyring when a round trip works, else in the 0600 file; returns where it went. */
  save(stored: Stored): Promise<StoreKind>;
  clear(issuer: string): Promise<void>;
}

interface ToolResult {
  code: number | null;
  stdout: string;
  missing: boolean;
}

function runTool(command: string, args: string[], stdin?: string): Promise<ToolResult> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "ignore"] });
    } catch {
      resolve({ code: null, stdout: "", missing: true });
      return;
    }
    let stdout = "";
    let done = false;
    const finish = (r: ToolResult): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ code: null, stdout: "", missing: false });
    }, TOOL_TIMEOUT_MS);
    child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    emitter(child).on("error", (error: NodeJS.ErrnoException) => finish({ code: null, stdout: "", missing: error.code === "ENOENT" }));
    emitter(child).on("close", (code: number | null) => finish({ code, stdout, missing: false }));
    if (stdin !== undefined) {
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(stdin);
    }
  });
}

interface Keyring {
  put(issuer: string, secret: string): Promise<boolean>;
  get(issuer: string): Promise<string | undefined>;
  drop(issuer: string): Promise<void>;
}

// Linux: libsecret's secret-tool (the secret goes over stdin, never argv). macOS: security, run as `security -i` with the command
// on stdin, so the secret (hex, in `-X`) is never in argv, where any process of the user could read it with `ps`.
const secretTool: Keyring = {
  async put(issuer, secret) {
    const r = await runTool("secret-tool", ["store", "--label", SERVICE, "service", SERVICE, "issuer", issuer], secret);
    return r.code === 0;
  },
  async get(issuer) {
    const r = await runTool("secret-tool", ["lookup", "service", SERVICE, "issuer", issuer]);
    return r.code === 0 && r.stdout !== "" ? r.stdout : undefined;
  },
  async drop(issuer) {
    await runTool("secret-tool", ["clear", "service", SERVICE, "issuer", issuer]);
  },
};

/** One argument of a `security -i` command line: in double quotes, with a backslash before a quote or a backslash. */
const quoted = (value: string): string => `"${value.replace(/[\\"]/g, "\\$&")}"`;

const macSecurity: Keyring = {
  async put(issuer, secret) {
    if (/[\r\n]/.test(issuer)) return false;
    const command = `add-generic-password -U -s ${quoted(SERVICE)} -a ${quoted(issuer)} -X ${Buffer.from(secret, "utf8").toString("hex")}\n`;
    const r = await runTool("security", ["-i"], command);
    return r.code === 0;
  },
  async get(issuer) {
    const r = await runTool("security", ["find-generic-password", "-s", SERVICE, "-a", issuer, "-w"]);
    const value = r.stdout.replace(/\n$/, "");
    return r.code === 0 && value !== "" ? value : undefined;
  },
  async drop(issuer) {
    await runTool("security", ["delete-generic-password", "-s", SERVICE, "-a", issuer]);
  },
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function parseStored(text: string, issuerFallback?: string): Stored | undefined {
  try {
    const v: unknown = JSON.parse(text);
    if (!isObject(v) || typeof v.refresh_token !== "string" || v.refresh_token === "") return undefined;
    const issuer = typeof v.issuer === "string" ? v.issuer : issuerFallback;
    if (issuer === undefined || typeof v.client_id !== "string") return undefined;
    return { issuer, client_id: v.client_id, refresh_token: v.refresh_token };
  } catch {
    return undefined;
  }
}

export function refreshTokenFile(source: EnvSource = processEnv()): string {
  return join(configDir(source), FILE_NAME);
}

async function readFileStore(file: string, issuer: string): Promise<Stored | undefined> {
  let st;
  try {
    st = await lstat(file);
  } catch {
    return undefined;
  }
  const uid = process.getuid?.();
  if (!st.isFile() || (uid !== undefined && st.uid !== uid) || (st.mode & GROUP_OTHER_BITS) !== 0) {
    throw new StoreError(`${file} is a link, is not ours, or is readable by others; delete it and log in again`);
  }
  const stored = parseStored(await readFile(file, "utf8"));
  return stored !== undefined && stored.issuer === issuer ? stored : undefined;
}

async function writeFileStore(file: string, stored: Stored): Promise<void> {
  const dir = join(file, "..");
  const created = await mkdir(dir, { recursive: true, mode: DIR_MODE });
  if (created !== undefined) await chmod(dir, DIR_MODE);
  const dst = await lstat(dir);
  const uid = process.getuid?.();
  if (!dst.isDirectory() || (uid !== undefined && dst.uid !== uid) || (dst.mode & GROUP_OTHER_WRITE) !== 0) {
    throw new StoreError(`${dir} is not ours or is writable by others; the refresh token is not stored there`);
  }
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(tmp, "wx", FILE_MODE);
  try {
    await handle.writeFile(`${JSON.stringify(stored)}\n`);
  } finally {
    await handle.close();
  }
  try {
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

export function openStore(source: EnvSource = processEnv()): TokenStore {
  const forced = source[EnvVar.TokenStore];
  const file = refreshTokenFile(source);
  // `HOOK_KEYRING_TOOL=security` (a test seam) makes a Linux test run the macOS code path against a stand-in `security`.
  const platform = testSeams(source) && source[EnvVar.KeyringTool] === "security" ? "darwin" : process.platform;
  const keyring: Keyring | undefined = platform === "darwin" ? macSecurity : platform === "linux" ? secretTool : undefined;
  const useKeyring = forced !== "file" && keyring !== undefined;

  async function fromKeyring(issuer: string): Promise<Stored | undefined> {
    if (!useKeyring) return undefined;
    const secret = await keyring.get(issuer);
    return secret === undefined ? undefined : parseStored(secret, issuer);
  }

  return {
    async load(issuer) {
      const kept = await fromKeyring(issuer);
      if (kept !== undefined && kept.issuer === issuer) return kept;
      return readFileStore(file, issuer);
    },
    async save(stored) {
      if (useKeyring) {
        const secret = JSON.stringify({ client_id: stored.client_id, refresh_token: stored.refresh_token });
        if ((await keyring.put(stored.issuer, secret)) && (await keyring.get(stored.issuer)) === secret) {
          await rm(file, { force: true });
          return "keyring";
        }
      }
      if (forced === "keyring") throw new StoreError("the keyring is forced (HOOK_TOKEN_STORE=keyring) but a store and lookup round trip failed");
      if (useKeyring) await keyring.drop(stored.issuer);
      await writeFileStore(file, stored);
      return "file";
    },
    async clear(issuer) {
      if (useKeyring) await keyring.drop(issuer);
      await rm(file, { force: true });
    },
  };
}
