import { ClaudeHook, EnvDefault, EnvVar } from "@stateforge-labs/harness-hooks";

export interface RenderOptions {
  url: string;
  repo: string;
  bun: string;
  socketPath?: string;
}

export const HOOK_TIMEOUT_S = 10;
const ENG_PRE_TOOL_MATCHER = "Agent|Bash";
const ENG_POST_TOOL_MATCHER = "Agent";
export const ENG_HOOKS: ReadonlyArray<{ event: string; matcher?: string }> = [
  { event: ClaudeHook.SessionStart },
  { event: ClaudeHook.SubagentStart },
  { event: ClaudeHook.PreToolUse, matcher: ENG_PRE_TOOL_MATCHER },
  { event: ClaudeHook.PostToolUse, matcher: ENG_POST_TOOL_MATCHER },
  { event: ClaudeHook.SubagentStop },
];

export function systemdUnit(o: RenderOptions, stateDir: string): string {
  const port = new URL(o.url).port || "80";
  return [
    "[Unit]",
    "Description=harness-hooks: hook server for Claude Code, Codex and OpenCode",
    "After=network.target",
    "",
    "[Service]",
    `WorkingDirectory=${o.repo}`,
    `ExecStart=${o.bun} ${o.repo}/src/server.ts`,
    `Environment=${EnvVar.Port}=${port}`,
    `Environment=${EnvVar.HookHost}=${EnvDefault.HookHost}`,
    ...(o.socketPath ? [`Environment=${EnvVar.HookSocket}=${o.socketPath}`] : []),
    `Environment=${EnvVar.HookLogFile}=${stateDir}/events.jsonl`,
    "Restart=on-failure",
    "RestartSec=2",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}
