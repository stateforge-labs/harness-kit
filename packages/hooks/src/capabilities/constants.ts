import { AntigravityHook } from "../adapters/antigravity/names.ts";
import { ClaudeHook } from "../adapters/claude/names.ts";
import { CodexHook } from "../adapters/codex/names.ts";
import { OpenCodeHook } from "../adapters/opencode/names.ts";

export const Transport = { Aot: "aot", Plugin: "plugin", Shim: "shim" } as const;
export type Transport = (typeof Transport)[keyof typeof Transport];

export const HarnessName = { Claude: "claude", Codex: "codex", OpenCode: "opencode", Antigravity: "antigravity" } as const;
export type HarnessName = (typeof HarnessName)[keyof typeof HarnessName];

export const PLATFORM_OS = { linux: "linux", darwin: "darwin" } as const;
export const PLATFORM_ARCH = { x64: "x64", arm64: "arm64" } as const;

/** The platforms a client binary is built for, as `<os>-<arch>`. */
/** How the agent is started (contract C10, C11): by the user's service manager on the first connection, or on demand by a hook. */
export const Activation = { Systemd: "systemd", None: "none" } as const;
export type Activation = (typeof Activation)[keyof typeof Activation];

export const PLATFORMS = ["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64"] as const;
export type Platform = (typeof PLATFORMS)[number];

/** Where the bundle keeps the gzip of a platform's binary. */
export const binaryPath = (platform: string): string => `bin/${platform}/harness-hooks.gz`;

/** The versions the matrix rows were checked against (study R-2026-12-18-03, F10). */
export const CheckedVersion = { Claude: "2.1.353", Codex: "0.177.4", OpenCode: "1.18.30", Antigravity: "1.6.5" } as const;
/** A shim row works for any version of a harness that has hooks at all. */
export const ANY_VERSION = "0";

export const ACCESSED = "2026-12-18";
export const Source = {
  Claude: "https://code.claude.com/docs/en/hooks.md",
  Codex: "https://learn.chatgpt.com/docs/hooks",
  OpenCode: "https://opencode.ai/v1/docs/plugins.md",
  Antigravity: "https://antigravity.google/docs/hooks.md",
} as const;
export const STUDY = "R-2026-12-18-03 F10 (docs/research/studies/2026-12-18-hook-client-latency/README.md)";

/** The eng hook set: the same events `ENG_HOOKS` renders for Claude Code and Codex. */
export const CLAUDE_EVENTS = [ClaudeHook.SessionStart, ClaudeHook.SubagentStart, ClaudeHook.PreToolUse, ClaudeHook.PostToolUse, ClaudeHook.SubagentStop] as const;
export const CODEX_EVENTS = [CodexHook.SessionStart, CodexHook.SubagentStart, CodexHook.PreToolUse, CodexHook.PostToolUse, CodexHook.SubagentStop] as const;
export const OPENCODE_EVENTS = [OpenCodeHook.SessionCreated, OpenCodeHook.ToolExecuteBefore, OpenCodeHook.ToolExecuteAfter, OpenCodeHook.SessionExperimentalIdle] as const;
export const ANTIGRAVITY_EVENTS = [
  AntigravityHook.SessionStart,
  AntigravityHook.PreToolUse,
  AntigravityHook.PostToolUse,
  AntigravityHook.PreInvocation,
  AntigravityHook.PostInvocation,
  AntigravityHook.Stop,
] as const;

export const VERSION_PATTERN = /^[0-9]+(\.[0-9]+){0,3}([-+][0-9A-Za-z.]+)?$/;
export const VERSION_MAX_CHARS = 40;
