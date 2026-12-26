/** The version of the layout of a stored session; the head entry carries it. */
export const SESSION_FORMAT = 1;

export const PROJECT_KEY = "opencode";

/** The two kinds of entry in a store. Each is written once, under a uuid of its own, which its JSON repeats. */
export const EntryType = { Message: "message", Head: "head" } as const;

export const MessageType = { User: "user", Assistant: "assistant", Synthetic: "synthetic", Compaction: "compaction" } as const;
export type MessageType = (typeof MessageType)[keyof typeof MessageType];

/** The message types of OpenCode 2.5.1 that put nothing before the model, so a stored session leaves them out; `system` is its own update, which our hook takes out. */
export const SILENT_TYPES: ReadonlySet<unknown> = new Set(["agent-switched", "model-switched", "idle", "system"]);

export const ContentType = { Text: "text", Reasoning: "reasoning", Tool: "tool", File: "file" } as const;

export const ToolState = { Completed: "completed", Failed: "error" } as const;

export const CompactionStatus = "completed";

export const MESSAGE_ID_START = "msg_";

export const DATA_URI_START = "data:";

/** What stands in stored text for a folder of the run; the characters are of no language, so that no text holds them by chance. */
export const PlaceMark = { cwd: "\uE000cwd\uE001", configDir: "\uE000config\uE001", home: "\uE000home\uE001", tmpDir: "\uE000tmp\uE001" } as const;

export const ResumedInfo = { Project: "resumed", Title: "session" } as const;

export const StoreMessage = {
  Failed: "the transcript store rejected a write",
  Unreadable: "the stored session cannot be read",
  NoLoad: "the transcript store could not be read",
  Rejected: "the transcript store rejected a write",
  NotWhole: "a message of the session could not be put together",
  UnknownShape: "a message of the session is not of a shape this version stores",
  NoHead: "there are entries but no head entry",
  BadHead: "the head entry is not one of this session",
  OtherFormat: "the session was stored by another version of the format",
  Missing: "the head names a message that is not stored",
  Twice: "the head names one message twice",
  SameUuid: "two entries of one uuid hold different text",
  BadCheckpoint: "the checkpoint names no message of the stored session",
  NotFound: "the session to resume was not found",
} as const;
