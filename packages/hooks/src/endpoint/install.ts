import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { PLATFORMS } from "../capabilities/constants.ts";
import { Header, InstallReply, Status } from "./constants.ts";

const MANIFEST = "manifest.json";
const SCHEMA = 1;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
// Client binaries are `bin/<platform>/<name>`; they are hashed once at load and served from disk, never held in memory.
const BINARY_PATH = /^bin\/([a-z0-9]+-[a-z0-9]+)\/[A-Za-z0-9._-]+$/;
// `manifest` and `manifest.txt` are the negotiation routes, so no bundle file may take those names.
const RESERVED_PATHS: ReadonlySet<string> = new Set(["manifest", "manifest.txt"]);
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
  tmpl: "text/plain; charset=utf-8",
  md: "text/plain; charset=utf-8",
};

/** One file the server may serve: its bytes are in memory, or `diskPath` names a regular file that is streamed. */
export interface InstallFile {
  readonly bytes?: Uint8Array;
  readonly diskPath?: string;
  readonly size: number;
  readonly sha256: string;
  readonly contentType: string;
  readonly cacheControl: string;
  /** A client binary's platform (`linux-x64`); set only for files under `bin/<platform>/`. */
  readonly platform?: string;
  /** For a `.gz` file: the sha256 and size after the client unpacks it. */
  readonly unpackedSha256?: string;
  readonly unpackedSize?: number;
}

/** The fields of the bundle's `manifest.json` that the negotiated manifest repeats. */
export interface InstallMeta {
  readonly name: string;
  readonly version: string;
  readonly serial: number;
  readonly commit: string;
  readonly builtAt: string;
}

/** A bundle whose every file matched its manifest entry when it was loaded. */
export interface InstallBundle {
  /** `<package version>+<serial>`, the label that goes in the log. */
  readonly version: string;
  readonly meta: InstallMeta;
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
  /** Set for `manifest` and `manifest.txt` that were negotiated: labels only. */
  negotiation?: InstallNegotiation;
}

export interface InstallNegotiation {
  platform: string | null;
  /** The versions the client reported, per harness. */
  versions: Record<string, string>;
  /** The distinct transports chosen. */
  transports: string[];
}

export interface InstallOptions {
  bundle: InstallBundle;
  onServed?: (served: InstallServed) => void;
}

const sha256Of = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const contentTypeOf = (path: string): string => CONTENT_TYPES[path.slice(path.lastIndexOf(".") + 1)] ?? OCTETS;

const isSegmentSafe = (path: string): boolean => path.split("/").every((segment) => segment !== "." && segment !== "..");

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

async function regularSize(file: string, path: string): Promise<number> {
  const info = await lstat(file);
  if (!info.isFile()) throw new Error(InstallReply.NotRegular(path));
  return info.size;
}

async function readRegular(dir: string, path: string): Promise<Uint8Array> {
  const file = join(dir, path);
  if ((await regularSize(file, path)) > MAX_FILE_BYTES) throw new Error(InstallReply.TooLarge(path));
  return new Uint8Array(await readFile(file));
}

/** sha256 of a file read in chunks, so a large binary is never held whole. */
async function sha256OfFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function loadEntry(dir: string, entry: Entry): Promise<InstallFile> {
  const common = { contentType: contentTypeOf(entry.path), cacheControl: CACHE_CONTROL, platform: entry.platform, unpackedSha256: entry.unpackedSha256, unpackedSize: entry.unpackedSize };
  if (entry.platform !== undefined) {
    const diskPath = join(dir, entry.path);
    const size = await regularSize(diskPath, entry.path);
    if (size !== entry.size || (await sha256OfFile(diskPath)) !== entry.sha256) throw new Error(InstallReply.Mismatch(entry.path));
    return { ...common, diskPath, size, sha256: entry.sha256 };
  }
  const bytes = await readRegular(dir, entry.path);
  const sha256 = sha256Of(bytes);
  if (sha256 !== entry.sha256 || bytes.byteLength !== entry.size) throw new Error(InstallReply.Mismatch(entry.path));
  return { ...common, bytes, size: bytes.byteLength, sha256 };
}

interface Entry {
  path: string;
  sha256: string;
  size: number;
  platform?: string;
  unpackedSha256?: string;
  unpackedSize?: number;
}

const isWhole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function parseEntry(item: unknown, seen: Set<string>): Entry {
  if (!isRecord(item)) throw new Error(InstallReply.BadManifest("a file entry must be an object"));
  const { path, sha256, size, platform, unpacked_sha256: unpackedSha256, unpacked_size: unpackedSize } = item;
  if (typeof path !== "string" || !BUNDLE_PATH.test(path) || !isSegmentSafe(path) || path === MANIFEST || RESERVED_PATHS.has(path)) {
    throw new Error(InstallReply.BadManifest("a file path is not allowed"));
  }
  if (seen.has(path)) throw new Error(InstallReply.BadManifest(`${path} is listed twice`));
  seen.add(path);
  if (typeof sha256 !== "string" || !SHA256.test(sha256)) throw new Error(InstallReply.BadManifest(`${path} has no sha256`));
  if (!isWhole(size)) throw new Error(InstallReply.BadManifest(`${path} has no size`));
  const entry: Entry = { path, sha256, size };
  const dirPlatform = BINARY_PATH.exec(path)?.[1];
  if (dirPlatform !== undefined) {
    if (platform !== dirPlatform || !(PLATFORMS as readonly string[]).includes(dirPlatform)) throw new Error(InstallReply.BadManifest(`${path} needs platform ${dirPlatform}`));
  } else if (platform !== undefined) throw new Error(InstallReply.BadManifest(`${path} is not under bin/<platform>/ but names a platform`));
  if (typeof platform === "string") entry.platform = platform;
  if ((unpackedSha256 === undefined) !== (unpackedSize === undefined)) throw new Error(InstallReply.BadManifest(`${path} needs both unpacked_sha256 and unpacked_size`));
  if (unpackedSha256 !== undefined) {
    if (typeof unpackedSha256 !== "string" || !SHA256.test(unpackedSha256) || !isWhole(unpackedSize)) throw new Error(InstallReply.BadManifest(`${path} has a bad unpacked_sha256 or unpacked_size`));
    entry.unpackedSha256 = unpackedSha256;
    entry.unpackedSize = unpackedSize;
  } else if (entry.platform !== undefined && path.endsWith(".gz")) throw new Error(InstallReply.BadManifest(`${path} needs unpacked_sha256 and unpacked_size`));
  return entry;
}

function parseManifest(text: string): { version: string; meta: InstallMeta; entries: Entry[] } {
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
  const entries = files.map((item) => parseEntry(item, seen));
  const { name, commit, built_at: builtAt } = doc;
  const meta: InstallMeta = { name: typeof name === "string" ? name : "", version, serial, commit: typeof commit === "string" ? commit : "", builtAt: typeof builtAt === "string" ? builtAt : "" };
  return { version: `${version}+${serial}`, meta, entries };
}

/** The manifest without the files under `bin/<platform>/` (unchanged bytes when there are none). */
function legacyManifest(bytes: Uint8Array): Uint8Array {
  const doc = JSON.parse(new TextDecoder().decode(bytes)) as { files?: { platform?: unknown }[] };
  if (!Array.isArray(doc.files) || !doc.files.some((f) => f.platform !== undefined)) return bytes;
  return new TextEncoder().encode(`${JSON.stringify({ ...doc, files: doc.files.filter((f) => f.platform === undefined) }, null, 2)}\n`);
}

/**
 * Reads `dir`, checks every file against `manifest.json` and keeps the bytes in memory, so what is served is what was
 * checked. Client binaries (`bin/<platform>/...`) are the exception: they are hashed once with a streamed read and served from disk. Any problem (no directory, a bad manifest, a file that differs) gives `ok: false` with a reason; the caller
 * then serves nothing. The bundle is not signed; the gateway authenticates every request.
 */
export async function loadInstallBundle(dir: string): Promise<InstallLoad> {
  try {
    const manifest = await readRegular(dir, MANIFEST);
    const { version, meta, entries } = parseManifest(new TextDecoder().decode(manifest));
    const files = new Map<string, InstallFile>();
    // `manifest.json` is what the first release (and the bootstrap) fetch, with no query: it lists every file and downloads them all. They
    // have no use for the compiled binaries, so that view leaves them out; a negotiating client asks for `manifest.txt` and gets its own.
    const legacy = legacyManifest(manifest);
    files.set(MANIFEST, { bytes: legacy, size: legacy.byteLength, sha256: sha256Of(legacy), contentType: contentTypeOf(MANIFEST), cacheControl: CACHE_CONTROL });
    for (const entry of entries) files.set(entry.path, await loadEntry(dir, entry));
    return { ok: true, bundle: { version, meta, files } };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export function matches(header: string | null, sha256: string): boolean {
  if (header === null) return false;
  return header.split(",").some((tag) => {
    const value = tag.trim().replace(/^W\//, "");
    return value === "*" || value === `"${sha256}"`;
  });
}

const plain = (body: string, status: number) => new Response(body, { status });

/** The cache and type headers every install answer carries. */
export const installHeaders = (sha256: string, cacheControl = CACHE_CONTROL): Record<string, string> => ({
  [Header.ETag]: `"${sha256}"`,
  [Header.CacheControl]: cacheControl,
  [Header.ContentTypeOptions]: "nosniff",
});

/** The body of a disk file: Bun streams it from the file; elsewhere a read stream does. */
function diskBody(path: string): Blob | ReadableStream {
  const bun = (globalThis as { Bun?: { file(path: string): Blob } }).Bun;
  return bun !== undefined ? bun.file(path) : (Readable.toWeb(createReadStream(path)) as ReadableStream);
}

/** Answers one `GET` or `HEAD` for a path under `/install/`; the caller has already checked the method and the admission. */
export function serveInstallFile(bundle: InstallBundle, rest: string, req: Request): { response: Response; file: string | null } {
  const file = bundle.files.get(rest);
  if (file === undefined) return { response: plain(InstallReply.NotFound, Status.NotFound), file: null };
  const headers = installHeaders(file.sha256, file.cacheControl);
  if (matches(req.headers.get(Header.IfNoneMatch), file.sha256)) return { response: new Response(null, { status: Status.NotModified, headers }), file: rest };
  headers[Header.ContentType] = file.contentType;
  headers[Header.ContentLength] = String(file.size);
  const body = req.method === "HEAD" ? null : (file.bytes ?? diskBody(file.diskPath!));
  return { response: new Response(body, { status: Status.Ok, headers }), file: rest };
}
