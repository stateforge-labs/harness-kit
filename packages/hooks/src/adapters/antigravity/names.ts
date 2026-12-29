export const AntigravityHook = {
  PostInvocation: "PostInvocation",
  PostToolUse: "PostToolUse",
  PreInvocation: "PreInvocation",
  PreToolUse: "PreToolUse",
  SessionStart: "SessionStart",
  Stop: "Stop",
} as const;

export type AntigravityHookName = (typeof AntigravityHook)[keyof typeof AntigravityHook];

export const AntigravityTool = {
  AskPermission: "ask_permission",
  CallMcpTool: "call_mcp_tool",
  EditFile: "edit_file",
  ReadFile: "read_file",
  RunCommand: "run_command",
  SearchWeb: "search_web",
  ViewFile: "view_file",
  WriteFile: "write_file",
  WriteToFile: "write_to_file",
} as const;

export type AntigravityToolName = (typeof AntigravityTool)[keyof typeof AntigravityTool];
