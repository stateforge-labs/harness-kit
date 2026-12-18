import { ClaudeHook, EnvDefault, EnvVar, Harness, WORKTREE_TIMEOUT_MS, adapters, shimPath } from "@stateforge-labs/harness-hooks";

export interface RenderOptions {
  url: string;
  repo: string;
  bun: string;
  curlShimFile?: (harness: string) => string;
  socketPath?: string;
  headersHelper?: string;
  envHeaders?: string;
  eng?: boolean;
}

const CLAUDE_COMMAND_ONLY: ReadonlySet<string> = new Set([ClaudeHook.SessionStart, ClaudeHook.Setup]);
const CLAUDE_WORKTREE_HOOKS: ReadonlySet<string> = new Set([ClaudeHook.WorktreeCreate, ClaudeHook.WorktreeRemove]);
export const HOOK_TIMEOUT_S = 10;
const WORKTREE_HOOK_TIMEOUT_S = WORKTREE_TIMEOUT_MS / 1000;
export const ENG_ENV_HEADERS = "ENG_PROJECT=project,ENG_AGENT_ROLE=role";
const ENG_PRE_TOOL_MATCHER = "Agent|Bash";
const ENG_POST_TOOL_MATCHER = "Agent";
export const ENG_HOOKS: ReadonlyArray<{ event: string; matcher?: string }> = [
  { event: ClaudeHook.SessionStart },
  { event: ClaudeHook.SubagentStart },
  { event: ClaudeHook.PreToolUse, matcher: ENG_PRE_TOOL_MATCHER },
  { event: ClaudeHook.PostToolUse, matcher: ENG_POST_TOOL_MATCHER },
  { event: ClaudeHook.SubagentStop },
];

const events = (harness: string): string[] => Object.keys(adapters.get(harness)!.jsonSchemas()).sort();
const shellQuote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;
const SHELL_SAFE_WORD = /^[A-Za-z0-9:\/._~@%+=,-]+$/;
export const shellWord = (text: string): string => (SHELL_SAFE_WORD.test(text) ? text : shellQuote(text));
const shimCommand = (o: RenderOptions, harness: string, event: string): string => {
  if (o.curlShimFile) return `${shellQuote(o.curlShimFile(harness))} ${event}`;
  const assignments = [`${EnvVar.HookUrl}=${shellWord(o.url)}`];
  if (o.headersHelper) assignments.push(`${EnvVar.HeadersHelper}=${shellQuote(o.headersHelper)}`);
  if (o.envHeaders) assignments.push(`${EnvVar.ShimEnvHeaders}=${shellQuote(o.envHeaders)}`);
  return `${assignments.join(" ")} ${shellWord(o.bun)} ${shellWord(shimPath)} --harness ${harness}`;
};

function engClaudeHooks(o: RenderOptions): { hooks: Record<string, unknown[]> } {
  const hooks: Record<string, unknown[]> = {};
  for (const { event, matcher } of ENG_HOOKS) {
    const handler = { type: "command", command: shimCommand(o, Harness.Claude, event), timeout: HOOK_TIMEOUT_S };
    hooks[event] = [{ ...(matcher ? { matcher } : {}), hooks: [handler] }];
  }
  return { hooks };
}

export function claudeHooks(o: RenderOptions): { hooks: Record<string, unknown[]> } {
  if (o.eng) return engClaudeHooks(o);
  const hooks: Record<string, unknown[]> = {};
  for (const event of events(Harness.Claude)) {
    const handler = o.socketPath || CLAUDE_COMMAND_ONLY.has(event)
      ? { type: "command", command: shimCommand(o, Harness.Claude, event), timeout: HOOK_TIMEOUT_S }
      : { type: "http", url: `${o.url}/hook`, timeout: CLAUDE_WORKTREE_HOOKS.has(event) ? WORKTREE_HOOK_TIMEOUT_S : HOOK_TIMEOUT_S };
    hooks[event] = [{ hooks: [handler] }];
  }
  return { hooks };
}

export function codexHooks(o: RenderOptions): { hooks: Record<string, unknown[]> } {
  const hooks: Record<string, unknown[]> = {};
  for (const event of events(Harness.Codex)) {
    hooks[event] = [{ hooks: [{ type: "command", command: shimCommand(o, Harness.Codex, event) }] }];
  }
  return { hooks };
}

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
