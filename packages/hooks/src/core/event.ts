export const Harness = { Claude: "claude", Codex: "codex", OpenCode: "opencode", Antigravity: "antigravity" } as const;
export type HarnessId = (typeof Harness)[keyof typeof Harness];
export type MetaValue = string | number | boolean | null;

export const Kind = {
  SessionStart: "session-start",
  SessionEnd: "session-end",
  PromptSubmit: "prompt-submit",
  PreTool: "pre-tool",
  PostTool: "post-tool",
  PostToolFailure: "post-tool-failure",
  PermissionRequest: "permission-request",
  SubagentStart: "subagent-start",
  SubagentStop: "subagent-stop",
  Stop: "stop",
  PreCompact: "pre-compact",
  PostCompact: "post-compact",
  WorktreeCreate: "worktree-create",
  WorktreeRemove: "worktree-remove",
  Other: "other",
} as const;
export type NeutralKind = (typeof Kind)[keyof typeof Kind];

export interface Spawn {
  brief: string;
  model: string | null;
}

export interface ToolRef {
  name: string;
  callId: string | null;
  /** The arguments of the call as the harness sent them, or null when the payload carries none. */
  input: unknown;
  /**
   * The MCP server that owns the tool, where the caller of the pipeline knows the servers of the run; `name` is then the name without
   * the server. A decoded hook payload says null and keeps the raw name.
   */
  server: string | null;
}

export interface WorktreeRef {
  cwd: string | null;
  name?: string;
  path?: string;
}

export interface NeutralEvent {
  /** One of the built-in words, or the word of an engine written outside this library. */
  harness: HarnessId | (string & {});
  kind: NeutralKind;
  native: string;
  session: string | null;
  tool?: ToolRef;
  spawn?: Spawn;
  worktree?: WorktreeRef;
  source?: "startup" | "resume" | "clear" | "compact" | "fork";
}
