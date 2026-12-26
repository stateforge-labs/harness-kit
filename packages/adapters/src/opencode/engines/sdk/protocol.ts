import type { JsonObject, JsonValue } from "../../../core/json.ts";
import type { FailedReason, Message, Part } from "./constants.ts";

/** One tool the child registers: the whole name the model sees, what it does and the schema of its input. */
export interface ChildTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonObject;
}

/** The first line: everything the child needs. The key travels here and in no environment. */
export interface InitMessage {
  readonly type: typeof Message.Init;
  readonly entry: string;
  readonly key: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly instructions: string;
  readonly tools: readonly ChildTool[];
  readonly cwd: string;
  readonly configDir: string;
  readonly effort: string | null;
  readonly keep: boolean;
  readonly restore: JsonObject | null;
}

/** A piece of one message of the session to restore. */
export interface RestoreMessage {
  readonly type: typeof Message.Restore;
  readonly piece: string;
  readonly more: boolean;
}

export interface PromptMessage {
  readonly type: typeof Message.Prompt;
  readonly text: string;
}

/** One part of a tool result: text, or a file of an allowed kind as base64. */
export type AnswerPart = { readonly type: typeof Part.Text; readonly text: string } | { readonly type: typeof Part.File; readonly mime: string; readonly data: string };

export interface AnswerMessage {
  readonly type: typeof Message.Answer;
  readonly ask: number;
  readonly ok: boolean;
  readonly content: readonly AnswerPart[];
}

export interface InterruptMessage {
  readonly type: typeof Message.Interrupt;
}

export interface CloseMessage {
  readonly type: typeof Message.Close;
}

export type ParentMessage = RestoreMessage | InitMessage | PromptMessage | AnswerMessage | GoMessage | InterruptMessage | CloseMessage;

export interface ReadyMessage {
  readonly type: typeof Message.Ready;
  readonly tools: readonly string[];
  readonly session: string;
}

export interface ToolCallMessage {
  readonly type: typeof Message.ToolCall;
  readonly ask: number;
  readonly name: string;
  readonly callId: string;
  readonly input: JsonValue;
}

export interface EventMessage {
  readonly type: typeof Message.Event;
  readonly event: string;
  readonly data: JsonObject;
}

export interface CancelCallMessage {
  readonly type: typeof Message.CancelCall;
  readonly ask: number;
}

/** The child asks before every model request of the run; `retry` says it is another try of a message already asked for. */
export interface RequestMessage {
  readonly type: typeof Message.Request;
  readonly ask: number;
  readonly retry: boolean;
}

export interface GoMessage {
  readonly type: typeof Message.Go;
  readonly ask: number;
  readonly send: boolean;
}

export interface EndedMessage {
  readonly type: typeof Message.Ended;
}

export interface FailedMessage {
  readonly type: typeof Message.Failed;
  readonly reason: FailedReason;
  readonly message: string;
  readonly error: JsonObject | null;
}

/** A piece of one message of the session that is new or has changed. */
export interface RecordMessage {
  readonly type: typeof Message.Record;
  readonly piece: string;
  readonly more: boolean;
}

/** Every record of this save was sent; `order` names all messages the session holds now. */
export interface SavedMessage {
  readonly type: typeof Message.Saved;
  readonly order: readonly string[];
}

export type KeptMessage = RecordMessage | SavedMessage;

export type ChildMessage = ReadyMessage | ToolCallMessage | CancelCallMessage | RequestMessage | EventMessage | EndedMessage | FailedMessage | KeptMessage;
