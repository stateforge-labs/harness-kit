import { createHash } from "node:crypto";
import { ClaudeHook } from "../adapters/claude/names.ts";
import {
  ACCESSED,
  Activation,
  ANY_VERSION,
  binaryPath,
  CheckedVersion,
  CLAUDE_EVENTS,
  CODEX_EVENTS,
  HarnessName,
  OPENCODE_EVENTS,
  PLATFORM_ARCH,
  PLATFORM_OS,
  PLATFORMS,
  Source,
  STUDY,
  Transport,
} from "./constants.ts";

export { Activation, Transport, HarnessName, PLATFORMS, binaryPath };

export interface CapabilityRow {
  id: string;
  harness: HarnessName;
  events: readonly string[];
  transport: Transport;
  /** The oldest harness version this row is known to work on; the checked version until an older one is checked. */
  minVersion: string;
  checkedVersion: string;
  source: { url: string; accessed: string };
  /** How the fresh access token gets into the request. */
  token: string;
  /** What the harness does when the hook fails. */
  failure: string;
  latency: { p50Ms: number; p95Ms: number; kind: "measured" | "derived"; study: string };
}

export interface Choice {
  transport: Transport;
  row: string;
  reason: string;
}

export interface Chosen {
  version: string;
  events: Record<string, Choice>;
}

export interface ChooseInput {
  platform: string | null;
  /** `http` hooks need the user manager to hold the relay port (contract C5); without it Claude's tool events use the binary. */
  activation: Activation;
  /** The client fails closed (HOOK_SHIM_FAIL=closed): Claude treats a refused or 403 `http` hook as non-blocking, so no event uses `http`. */
  failClosed?: boolean;
  versions: Partial<Record<HarnessName, string>>;
}

const row = (r: Omit<CapabilityRow, "source" | "checkedVersion"> & { source: keyof typeof Source; checkedVersion: string }): CapabilityRow => ({
  ...r,
  source: { url: Source[r.source], accessed: ACCESSED },
});

const claudeToolEvents = [ClaudeHook.SubagentStart, ClaudeHook.PreToolUse, ClaudeHook.PostToolUse, ClaudeHook.SubagentStop] as const;
const shimFailure = "exit 0 with {} (fail-open); fail-closed when HOOK_SHIM_FAIL=closed";
const shimToken = "the login agent's token per hook, over its 0600 socket";
const measured = (p50Ms: number, p95Ms: number) => ({ p50Ms, p95Ms, kind: "measured" as const, study: STUDY });
const derived = (p50Ms: number, p95Ms: number) => ({ p50Ms, p95Ms, kind: "derived" as const, study: STUDY });

/** Rows in order of preference: for an event, the first row whose version and transport fit wins. */
export const MATRIX: readonly CapabilityRow[] = [
  row({
    id: "claude-tools-http",
    harness: HarnessName.Claude,
    events: claudeToolEvents,
    transport: Transport.Http,
    minVersion: CheckedVersion.Claude,
    checkedVersion: CheckedVersion.Claude,
    source: "Claude",
    token: "the agent adds it: Claude Code posts to the agent's loopback listener, which holds the token",
    failure: "non-blocking: the hook fails open under its own timeout",
    latency: derived(5, 12),
  }),
  row({
    id: "claude-tools-aot",
    harness: HarnessName.Claude,
    events: claudeToolEvents,
    transport: Transport.Aot,
    minVersion: CheckedVersion.Claude,
    checkedVersion: CheckedVersion.Claude,
    source: "Claude",
    token: "the agent adds it: the compiled client sends the payload over the agent's socket, as for SessionStart",
    failure: "non-blocking: the hook fails open under its own timeout",
    latency: derived(15, 21),
  }),
  row({
    id: "claude-sessionstart-aot",
    harness: HarnessName.Claude,
    events: [ClaudeHook.SessionStart],
    transport: Transport.Aot,
    minVersion: CheckedVersion.Claude,
    checkedVersion: CheckedVersion.Claude,
    source: "Claude",
    token: "the agent adds it: the compiled client sends the payload over the agent's socket (http hooks are not supported for SessionStart)",
    failure: "exit 0 with {} (fail-open)",
    latency: derived(16, 22),
  }),
  row({
    id: "claude-shim",
    harness: HarnessName.Claude,
    events: CLAUDE_EVENTS,
    transport: Transport.Shim,
    minVersion: ANY_VERSION,
    checkedVersion: CheckedVersion.Claude,
    source: "Claude",
    token: shimToken,
    failure: shimFailure,
    latency: measured(61, 70),
  }),
  row({
    id: "codex-aot",
    harness: HarnessName.Codex,
    events: CODEX_EVENTS,
    transport: Transport.Aot,
    minVersion: CheckedVersion.Codex,
    checkedVersion: CheckedVersion.Codex,
    source: "Codex",
    token: "the agent adds it: the compiled client sends the payload over the agent's socket",
    failure: "exit 0 with {} (fail-open)",
    latency: derived(15, 21),
  }),
  row({
    id: "codex-shim",
    harness: HarnessName.Codex,
    events: CODEX_EVENTS,
    transport: Transport.Shim,
    minVersion: ANY_VERSION,
    checkedVersion: CheckedVersion.Codex,
    source: "Codex",
    token: shimToken,
    failure: shimFailure,
    latency: measured(64, 86),
  }),
  row({
    id: "opencode-plugin",
    harness: HarnessName.OpenCode,
    events: OPENCODE_EVENTS,
    transport: Transport.Plugin,
    minVersion: CheckedVersion.OpenCode,
    checkedVersion: CheckedVersion.OpenCode,
    source: "OpenCode",
    token: "the plugin asks the agent's socket for each call (an in-process plugin; the docs show no http or command hook kind)",
    failure: "the plugin returns null (fail-open)",
    latency: derived(4, 8),
  }),
  row({
    id: "opencode-shim",
    harness: HarnessName.OpenCode,
    events: OPENCODE_EVENTS,
    transport: Transport.Shim,
    minVersion: ANY_VERSION,
    checkedVersion: CheckedVersion.OpenCode,
    source: "OpenCode",
    token: "the same plugin file, unchanged: an older OpenCode keeps today's behaviour",
    failure: "the plugin returns null (fail-open)",
    latency: measured(0.9, 1.6),
  }),
];

const EVENTS: Record<HarnessName, readonly string[]> = { claude: CLAUDE_EVENTS, codex: CODEX_EVENTS, opencode: OPENCODE_EVENTS };
const NEEDS_BINARY: ReadonlySet<Transport> = new Set([Transport.Http, Transport.Aot]);

/** The platform of an `os`/`arch` pair as the client names them, or `null` when no binary is built for it. */
export function platformOf(os: string | undefined, arch: string | undefined): string | null {
  if (os === undefined || arch === undefined) return null;
  if (!Object.hasOwn(PLATFORM_OS, os) || !Object.hasOwn(PLATFORM_ARCH, arch)) return null;
  const platform = `${os}-${arch}`;
  return (PLATFORMS as readonly string[]).includes(platform) ? platform : null;
}

const parts = (version: string): { numbers: number[]; pre: string | null } => {
  const [core = "", ...rest] = version.split("+", 1)[0]!.split("-");
  return { numbers: core.split(".").map(Number), pre: rest.length > 0 ? rest.join("-") : null };
};

/** Numeric dotted compare; a pre-release suffix sorts below the release, and build metadata after `+` is ignored. Returns <0, 0 or >0. */
export function compareVersions(a: string, b: string): number {
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.numbers.length, y.numbers.length); i++) {
    const d = (x.numbers[i] ?? 0) - (y.numbers[i] ?? 0);
    if (d !== 0) return d;
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === null) return 1;
  if (y.pre === null) return -1;
  return x.pre < y.pre ? -1 : 1;
}

/** Picks a transport for every event of every harness that has a version. Each event gets the first row that fits, `shim` at worst. */
export function choose(input: ChooseInput): Record<string, Chosen> {
  const out: Record<string, Chosen> = {};
  for (const harness of Object.values(HarnessName)) {
    const version = input.versions[harness];
    if (version === undefined) continue;
    const events: Record<string, Choice> = {};
    for (const event of EVENTS[harness]) {
      const found = MATRIX.find(
        (r) => r.harness === harness && r.events.includes(event) && compareVersions(version, r.minVersion) >= 0 && (input.platform !== null || !NEEDS_BINARY.has(r.transport)) && (r.transport !== Transport.Http || (input.activation === Activation.Systemd && input.failClosed !== true)),
      );
      const preferred = MATRIX.find((r) => r.harness === harness && r.events.includes(event));
      if (found !== undefined && preferred !== undefined) events[event] = { transport: found.transport, row: found.id, reason: reasonOf(found, preferred, version, input.platform, input.activation, input.failClosed === true) };
    }
    out[harness] = { version, events };
  }
  return out;
}

function reasonOf(found: CapabilityRow, preferred: CapabilityRow, version: string, platform: string | null, activation: Activation, failClosed: boolean): string {
  const base = `${found.id}, checked on ${found.checkedVersion}, ${found.source.url} (${found.source.accessed})`;
  if (found === preferred) return `${version} >= ${found.minVersion}; ${base}`;
  const why = compareVersions(version, preferred.minVersion) < 0 ? `${version} is older than ${preferred.id} (${preferred.minVersion})` : platform === null ? `no client binary for platform ${platform ?? "none"}` : failClosed ? `${preferred.id} cannot fail closed (a refused or rejected http hook does not block); the client asked for fail=closed` : `${preferred.id} needs the user manager to hold the relay port (activation ${activation})`;
  return `${why}; ${base}`;
}

let sha: string | undefined;
/** Digest of every row, so a client sees when the matrix changed. */
export function matrixSha256(): string {
  sha ??= createHash("sha256").update(JSON.stringify(MATRIX)).digest("hex");
  return sha;
}

/**
 * The agent's start (contract C11): systemd socket activation on Linux with a client binary and a user manager the client detected;
 * on demand everywhere else. macOS stays on demand until the launchd path is tested on a Mac.
 */
export function chooseActivation(platform: string | null, manager: string | undefined): Activation {
  return platform !== null && platform.startsWith(`${PLATFORM_OS.linux}-`) && manager === Activation.Systemd ? Activation.Systemd : Activation.None;
}
