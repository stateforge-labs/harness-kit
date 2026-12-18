import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Header, InstallReply, Status } from "./constants.ts";

const MANIFEST = "manifest.json";
const SIGNATURE = "manifest.json.sig";
const SCHEMA = 1;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const BUNDLE_PATH = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const SHA256 = /^[0-9a-f]{64}$/;
// Every install file is authenticated and keeps one path across serials, so no shared cache may store it and every
// client revalidates (the ETag answers 304). `private` also keeps a CDN or proxy from replaying it without the gateway.
const CACHE_CONTROL = "private, no-cache";
const OCTETS = "application/octet-stream";
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  json: "application/json",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  sh: "text/plain; charset=utf-8",
  sig: "text/plain; charset=utf-8",
  tmpl: "text/plain; charset=utf-8",
  md: "text/plain; charset=utf-8",
};

/** One file the server holds in memory and may serve. */
export interface InstallFile {
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly contentType: string;
  readonly cacheControl: string;
}

/** A bundle whose every file matched its manifest entry when it was loaded. */
export interface InstallBundle {
  /** `<package version>+<serial>`, the label that goes in the log. */
  readonly version: string;
  readonly files: ReadonlyMap<string, InstallFile>;
}

export type InstallLoad = { ok: true; bundle: InstallBundle } | { ok: false; reason: string };

/** What the route reports for each `/install` request: labels only, never a header. */
export interface InstallServed {
  method: string;
  /** The manifest path that was asked for, or `null` when it is not listed. */
  file: string | null;
  status: number;
  version: string;
}

export interface InstallOptions {
  bundle: InstallBundle;
  onServed?: (served: InstallServed) => void;
}

const sha256Of = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const contentTypeOf = (path: string): string => CONTENT_TYPES[path.slice(path.lastIndexOf(".") + 1)] ?? OCTETS;

const isSegmentSafe = (path: string): boolean => path.split("/").every((segment) => segment !== "." && segment !== "..");

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

async function readRegular(dir: string, path: string): Promise<Uint8Array> {
  const file = join(dir, path);
  const info = await lstat(file);
  if (!info.isFile()) throw new Error(InstallReply.NotRegular(path));
  if (info.size > MAX_FILE_BYTES) throw new Error(InstallReply.TooLarge(path));
  return new Uint8Array(await readFile(file));
}

interface Entry {
  path: string;
  sha256: string;
  size: number;
}

function parseManifest(text: string): { version: string; entries: Entry[] } {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error(InstallReply.BadManifest("not JSON"));
  }
  if (!isRecord(doc) || doc.schema !== SCHEMA) throw new Error(InstallReply.BadManifest(`schema must be ${SCHEMA}`));
  const { version, serial, files } = doc;
  if (typeof version !== "string" || version === "") throw new Error(InstallReply.BadManifest("version must be a string"));
  if (typeof serial !== "number" || !Number.isSafeInteger(serial) || serial < 0) throw new Error(InstallReply.BadManifest("serial must be a whole number"));
  if (!Array.isArray(files) || files.length === 0) throw new Error(InstallReply.BadManifest("files must be a non-empty list"));
  const seen = new Set<string>();
  const entries = files.map((item): Entry => {
    if (!isRecord(item)) throw new Error(InstallReply.BadManifest("a file entry must be an object"));
    const { path, sha256, size } = item;
    if (typeof path !== "string" || !BUNDLE_PATH.test(path) || !isSegmentSafe(path) || path === MANIFEST || path === SIGNATURE) {
      throw new Error(InstallReply.BadManifest("a file path is not allowed"));
    }
    if (seen.has(path)) throw new Error(InstallReply.BadManifest(`${path} is listed twice`));
    seen.add(path);
    if (typeof sha256 !== "string" || !SHA256.test(sha256)) throw new Error(InstallReply.BadManifest(`${path} has no sha256`));
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) throw new Error(InstallReply.BadManifest(`${path} has no size`));
    return { path, sha256, size };
  });
  return { version: `${version}+${serial}`, entries };
}

/**
 * Reads `dir`, checks every file against `manifest.json` and keeps the bytes in memory, so what is served is what was
 * checked. Any problem (no directory, a bad manifest, a file that differs) gives `ok: false` with a reason; the caller
 * then serves nothing. The signature file is served when present but never checked here: it is for the clients.
 */
export async function loadInstallBundle(dir: string): Promise<InstallLoad> {
  try {
    const manifest = await readRegular(dir, MANIFEST);
    const { version, entries } = parseManifest(new TextDecoder().decode(manifest));
    const files = new Map<string, InstallFile>();
    files.set(MANIFEST, { bytes: manifest, sha256: sha256Of(manifest), contentType: contentTypeOf(MANIFEST), cacheControl: CACHE_CONTROL });
    const signature = await readRegular(dir, SIGNATURE).catch(() => null);
    if (signature !== null) files.set(SIGNATURE, { bytes: signature, sha256: sha256Of(signature), contentType: contentTypeOf(SIGNATURE), cacheControl: CACHE_CONTROL });
    for (const entry of entries) {
      const bytes = await readRegular(dir, entry.path);
      const sha256 = sha256Of(bytes);
      if (sha256 !== entry.sha256 || bytes.byteLength !== entry.size) throw new Error(InstallReply.Mismatch(entry.path));
      files.set(entry.path, { bytes, sha256, contentType: contentTypeOf(entry.path), cacheControl: CACHE_CONTROL });
    }
    return { ok: true, bundle: { version, files } };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function matches(header: string | null, sha256: string): boolean {
  if (header === null) return false;
  return header.split(",").some((tag) => {
    const value = tag.trim().replace(/^W\//, "");
    return value === "*" || value === `"${sha256}"`;
  });
}

const plain = (body: string, status: number) => new Response(body, { status });

/** Answers one `GET` or `HEAD` for a path under `/install/`; the caller has already checked the method and the admission. */
export function serveInstallFile(bundle: InstallBundle, rest: string, req: Request): { response: Response; file: string | null } {
  const file = bundle.files.get(rest);
  if (file === undefined) return { response: plain(InstallReply.NotFound, Status.NotFound), file: null };
  const headers: Record<string, string> = {
    [Header.ETag]: `"${file.sha256}"`,
    [Header.CacheControl]: file.cacheControl,
    [Header.ContentTypeOptions]: "nosniff",
  };
  if (matches(req.headers.get(Header.IfNoneMatch), file.sha256)) return { response: new Response(null, { status: Status.NotModified, headers }), file: rest };
  headers[Header.ContentType] = file.contentType;
  headers[Header.ContentLength] = String(file.bytes.byteLength);
  return { response: new Response(req.method === "HEAD" ? null : file.bytes, { status: Status.Ok, headers }), file: rest };
}
