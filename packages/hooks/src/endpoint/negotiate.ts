import { createHash } from "node:crypto";
import { Activation, binaryPath, HarnessName, Transport, VERSION_MAX_CHARS, VERSION_PATTERN } from "../capabilities/constants.ts";
import { choose, chooseActivation, matrixSha256, platformOf, type Chosen } from "../capabilities/matrix.ts";
import { Header, InstallReply, Status } from "./constants.ts";
import { installHeaders, matches, type InstallBundle, type InstallFile, type InstallNegotiation } from "./install.ts";

export const NEGOTIATE_JSON = "manifest";
export const NEGOTIATE_TEXT = "manifest.txt";

const SCHEMA = 2;
const JSON_TYPE = "application/json";
const TEXT_TYPE = "text/plain; charset=utf-8";
const PLATFORM_NONE = "none";
const OS_ARCH_PATTERN = /^[A-Za-z0-9_.-]{1,24}$/;
const Query = { Os: "os", Arch: "arch", Manager: "manager", Fail: "fail", Shim: "shim" } as const;
const FAIL_CLOSED = "closed";
const KEEP_SHIM = "keep";
const MANAGER_PATTERN = /^[a-z]{1,16}$/;

const INSTALL_SH = "install.sh";
// Without a client binary install.sh runs its JSON work with a runtime and this module (with one, `harness-hooks install-helper`).
const INSTALL_HELPER = "install/helper.mjs";
const SHIM_FILES = ["shim/run-shim.sh", "shim/hook-shim.mjs"] as const;
// Without a client binary the sh wrapper and the agent bundle run the login agent; with one, the binary is the agent and takes the wrapper's path.
const AGENT_FILES = ["bin/harness-hooks", "agent/harness-hooks.mjs"] as const;
const OPENCODE_FILES = ["opencode/harness-hooks.js", "opencode/loader.js"] as const;
const CODEX_TEMPLATE = "codex/hooks.json.tmpl";
const CLAUDE_PREFIX = "claude-marketplace/";
const CLAUDE_SHIM_PART = "/shim/";

export const isNegotiatePath = (rest: string): boolean => rest === NEGOTIATE_JSON || rest === NEGOTIATE_TEXT;

interface Asked {
  platform: string | null;
  activation: Activation;
  failClosed: boolean;
  /** `shim=keep`: the client still has the first release's hooks in use (sessions that loaded them), so the shim files stay listed. */
  keepShim: boolean;
  versions: Partial<Record<HarnessName, string>>;
}

/** Reads the query; a repeated name or a value that does not fit its pattern gives the reason, nothing is guessed. */
function parseQuery(url: URL, bundle: InstallBundle): Asked | string {
  const one = (name: string, pattern: RegExp, max: number): string | undefined | null => {
    const values = url.searchParams.getAll(name);
    if (values.length > 1) return null;
    const value = values[0];
    if (value === undefined || value === "") return undefined;
    return value.length <= max && pattern.test(value) ? value : null;
  };
  const os = one(Query.Os, OS_ARCH_PATTERN, 24);
  const arch = one(Query.Arch, OS_ARCH_PATTERN, 24);
  if (os === null) return InstallReply.BadQuery(Query.Os);
  if (arch === null) return InstallReply.BadQuery(Query.Arch);
  const manager = one(Query.Manager, MANAGER_PATTERN, 16);
  if (manager === null) return InstallReply.BadQuery(Query.Manager);
  const fail = one(Query.Fail, MANAGER_PATTERN, 16);
  if (fail === null) return InstallReply.BadQuery(Query.Fail);
  const shim = one(Query.Shim, MANAGER_PATTERN, 16);
  if (shim === null) return InstallReply.BadQuery(Query.Shim);
  const versions: Partial<Record<HarnessName, string>> = {};
  for (const harness of Object.values(HarnessName)) {
    const value = one(harness, VERSION_PATTERN, VERSION_MAX_CHARS);
    if (value === null) return InstallReply.BadQuery(harness);
    if (value !== undefined) versions[harness] = value;
  }
  const platform = platformOf(os, arch);
  // A bundle built without that platform's binary serves the shim, as it does for an unknown platform.
  const bundled = platform !== null && bundle.files.has(binaryPath(platform)) ? platform : null;
  return { platform: bundled, activation: chooseActivation(bundled, manager), failClosed: fail === FAIL_CLOSED, keepShim: shim === KEEP_SHIM, versions };
}

function pathsFor(bundle: InstallBundle, platform: string | null, chosen: Record<string, Chosen>, keepShim: boolean): string[] {
  const transports = (harness: HarnessName): Set<string> => new Set(Object.values(chosen[harness]?.events ?? {}).map((c) => c.transport));
  const claude = transports(HarnessName.Claude);
  const codex = transports(HarnessName.Codex);
  const opencode = transports(HarnessName.OpenCode);
  const usesShim = claude.has(Transport.Shim) || codex.has(Transport.Shim);
  const paths: string[] = [INSTALL_SH];
  if (platform !== null) paths.push(binaryPath(platform));
  else {
    paths.push(INSTALL_HELPER);
    if (usesShim || opencode.size > 0) paths.push(...AGENT_FILES);
  }
  if (usesShim || keepShim) paths.push(...SHIM_FILES);
  if (opencode.size > 0) paths.push(...OPENCODE_FILES);
  // The template carries the Codex event set, matchers and timeouts that install-helper codex-render keeps for every transport.
  if (codex.size > 0) paths.push(CODEX_TEMPLATE);
  if (chosen[HarnessName.Claude] !== undefined) {
    for (const path of bundle.files.keys()) {
      if (path.startsWith(CLAUDE_PREFIX) && (claude.has(Transport.Shim) || !path.includes(CLAUDE_SHIM_PART))) paths.push(path);
    }
  }
  return [...new Set(paths)].filter((path) => bundle.files.has(path)).sort();
}

const jsonFile = (path: string, f: InstallFile) => ({
  path,
  sha256: f.sha256,
  size: f.size,
  ...(f.unpackedSha256 === undefined ? {} : { unpacked_sha256: f.unpackedSha256, unpacked_size: f.unpackedSize }),
});

function textOf(bundle: InstallBundle, platform: string | null, activation: Activation, matrix: string, chosen: Record<string, Chosen>, files: [string, InstallFile][]): string {
  const { meta } = bundle;
  const lines = ["schema 2", `version ${meta.version}`, `serial ${meta.serial}`, `platform ${platform ?? PLATFORM_NONE}`, `activation ${activation}`, `matrix ${matrix}`];
  for (const [harness, { events }] of Object.entries(chosen)) {
    for (const [event, c] of Object.entries(events)) lines.push(`choice ${harness} ${event} ${c.transport} ${c.row}`);
  }
  for (const [path, f] of files) {
    lines.push(`file ${f.sha256} ${f.size} ${path}`);
    if (f.unpackedSha256 !== undefined) lines.push(`unpacked ${f.unpackedSha256} ${f.unpackedSize} ${path}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Answers `GET`/`HEAD` `/install/manifest` (JSON) or `/install/manifest.txt` for the client the query describes. */
export function serveNegotiated(bundle: InstallBundle, rest: string, req: Request): { response: Response; negotiation?: InstallNegotiation } {
  const query = parseQuery(new URL(req.url), bundle);
  if (typeof query === "string") return { response: new Response(query, { status: Status.BadRequest }) };
  const { platform, activation, failClosed, keepShim, versions } = query;
  const chosen = choose({ platform, activation, failClosed, versions });
  const files = pathsFor(bundle, platform, chosen, keepShim).map((path): [string, InstallFile] => [path, bundle.files.get(path)!]);
  const matrix = matrixSha256();
  const asText = rest === NEGOTIATE_TEXT;
  const body = asText
    ? textOf(bundle, platform, activation, matrix, chosen, files)
    : `${JSON.stringify({
        schema: SCHEMA,
        name: bundle.meta.name,
        version: bundle.meta.version,
        serial: bundle.meta.serial,
        commit: bundle.meta.commit,
        built_at: bundle.meta.builtAt,
        platform,
        activation,
        matrix,
        harnesses: chosen,
        files: files.map(([path, f]) => jsonFile(path, f)),
      }, null, 2)}\n`;
  const sha256 = createHash("sha256").update(body).digest("hex");
  const headers = installHeaders(sha256);
  const used = new Set(Object.values(chosen).flatMap((h) => Object.values(h.events).map((c) => c.transport)));
  const negotiation = { platform, versions: { ...versions }, transports: [...used].sort() };
  if (matches(req.headers.get(Header.IfNoneMatch), sha256)) return { response: new Response(null, { status: Status.NotModified, headers }), negotiation };
  headers[Header.ContentType] = asText ? TEXT_TYPE : JSON_TYPE;
  headers[Header.ContentLength] = String(Buffer.byteLength(body));
  return { response: new Response(req.method === "HEAD" ? null : body, { status: Status.Ok, headers }), negotiation };
}
