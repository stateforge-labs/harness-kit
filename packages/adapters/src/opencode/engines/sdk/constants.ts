/** Words and numbers the parent and the child both use; the child imports this file, so it imports nothing. */
export { OPENCODE_SDK_VERSION } from "../../sdk-version.ts";

export const Message = {
  Init: "init",
  Prompt: "prompt",
  Answer: "answer",
  Interrupt: "interrupt",
  Close: "close",
  Ready: "ready",
  ToolCall: "tool_call",
  Event: "event",
  Ended: "ended",
  Failed: "failed",
  CancelCall: "cancel_call",
  Request: "request",
  Go: "go",
  Restore: "restore",
  Record: "record",
  Saved: "saved",
} as const;

export const FailedReason = {
  Start: "start",
  Setup: "setup",
  ForeignRequest: "foreign-request",
  Stream: "stream",
  Protocol: "protocol",
  Execution: "execution",
  Interrupted: "interrupted",
  Export: "export",
} as const;
export type FailedReason = (typeof FailedReason)[keyof typeof FailedReason];

/** No line of the protocol is longer than this many characters. */
export const LINE_LIMIT = 16 * 1024 * 1024;

/** A message of the session travels in pieces of this many characters, so that its line stays under the limit when it is escaped. */
export const PIECE_CHARS = 2 * 1024 * 1024;

/** What one model message may cost in tries. The library counts the first try as attempt one. */
export const Retry = { Max: 5, MaxDelayMs: 30_000 } as const;

export const Part = { Text: "text", File: "file" } as const;

/** The only files a tool result may carry to the library; any other kind fails a run and spoils its session. */
export const IMAGE_MIMES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export const PDF_MIME = "application/pdf";
export const FILE_MIMES: readonly string[] = [...IMAGE_MIMES, PDF_MIME];

export const TOOL_NAME_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-";

export const PLUGIN_ID = "harness-adapters.bridge";
export const PLUGINS_OFF = "-*";
export const NEEDED_PLUGINS = [PLUGIN_ID, "opencode.agent", "opencode.config.agent", "opencode.config.provider", "opencode.config.compaction"] as const;

export const PluginState = { Active: "active", Failed: "failed" } as const;

export const Rule = { Any: "*", Deny: "deny", Allow: "allow" } as const;

export const Agent = { Build: "build" } as const;

/** The role under which OpenCode puts its own updates about the date, the folders and instruction files into the history. */
export const UPDATE_ROLE = "system";

export const RequestKind = { Primary: "primary", Compaction: "compaction" } as const;

export const ForeignRequest = {
  Kind: "a request of the kind",
  Unreadable: "a request that cannot be read",
  Tools: "a request with these tools:",
  System: "a request with another system text",
  Unnamed: "(unnamed)",
} as const;

export const Provider = {
  Id: "account",
  Package: "@opencode/ai/providers/anthropic",
  ContextTokens: 200_000,
  OutputTokens: 32_000,
  Capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"] },
} as const;

/** The thinking that goes with an effort word, spelled as OpenCode spells it for its own variants of Claude models. */
export const Thinking = { type: "adaptive", display: "summarized" } as const;

export const Database = { Memory: ":memory:" } as const;

export const LogLevel = { Error: "error" } as const;

export const LibraryEvent = {
  Connected: "server.connected",
  PluginsUpdated: "plugin.updated",
  Succeeded: "session.execution.succeeded",
  Failed: "session.execution.failed",
  Interrupted: "session.execution.interrupted",
} as const;

export const FORWARDED_EVENTS = [
  "session.step.started",
  "session.step.ended",
  "session.step.failed",
  "session.text.delta",
  "session.text.ended",
  "session.tool.input.started",
  "session.tool.called",
  "session.retry.scheduled",
  "session.compaction.started",
  "session.compaction.ended",
] as const;

export const ChildMessage = {
  Failed: "OpenCode did not start as asked",
  Plugins: "a plugin that the run needs did not start",
  Tools: "the tools of the session are not the tools of the run",
  Rules: "the permission rules of the run are not the last rules of the agent",
  Foreign: "a model request was not one of this run; it did not leave",
  StreamEnded: "the event stream of OpenCode ended while the run was open",
  Lock: "is not a tool of this run",
  BadLine: "the parent sent a line that is not a message of this protocol",
  OutOfOrder: "the parent sent a message that does not fit the state of the run",
  Unanswered: "the call was stopped",
  Export: "the session could not be read out of OpenCode",
  BadRestore: "the session to restore is not whole",
} as const;

export const CLOSE_LIMIT_MS = 2000;
