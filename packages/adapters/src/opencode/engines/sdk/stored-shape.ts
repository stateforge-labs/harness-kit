import { z } from "zod";
import { FILE_MIMES, TOOL_NAME_CHARS } from "./constants.ts";
import { CompactionStatus, ContentType, DATA_URI_START, MESSAGE_ID_START, MessageType, ToolState } from "./stored-constants.ts";

const record = z.record(z.string(), z.json());
const messageId = z.string().refine((id) => id.startsWith(MESSAGE_ID_START));
const toolName = z.string().refine((name) => name !== "" && [...name].every((char) => TOOL_NAME_CHARS.includes(char)));
const moment = z.number();

const base = { id: messageId, metadata: record.optional() };
const born = z.strictObject({ created: moment });
const tokens = z.strictObject({ input: z.number(), output: z.number(), reasoning: z.number(), cache: z.strictObject({ read: z.number(), write: z.number() }) });
const model = z.strictObject({ id: z.string(), providerID: z.string(), variant: z.string().optional() });
const error = z.strictObject({ type: z.string(), message: z.string(), status: z.number().int().optional(), retryAfterMs: z.number().int().optional() });

const textContent = z.strictObject({ type: z.literal(ContentType.Text), text: z.string() });
const fileContent = z.strictObject({
  type: z.literal(ContentType.File),
  uri: z.string().refine((uri) => uri.startsWith(DATA_URI_START)),
  mime: z.string().refine((mime) => FILE_MIMES.includes(mime)),
  name: z.string().optional(),
});
const toolContent = z.array(z.discriminatedUnion("type", [textContent, fileContent])).min(1);

const completed = z.strictObject({ status: z.literal(ToolState.Completed), input: record, content: toolContent, metadata: record.optional() });
const failed = z.strictObject({ status: z.literal(ToolState.Failed), input: record, error, content: toolContent.optional(), metadata: record.optional() });

const text = z.strictObject({ type: z.literal(ContentType.Text), text: z.string(), native: record.optional() });
const reasoning = z.strictObject({
  type: z.literal(ContentType.Reasoning),
  text: z.string(),
  native: record.optional(),
  time: z.strictObject({ created: moment, completed: moment.optional() }).optional(),
});
const tool = z.strictObject({
  type: z.literal(ContentType.Tool),
  id: z.string(),
  name: toolName,
  executed: z.boolean().optional(),
  native: record.optional(),
  state: z.discriminatedUnion("status", [completed, failed]),
  time: z.strictObject({ created: moment, ran: moment.optional(), completed: moment.optional() }),
});

const user = z.strictObject({ ...base, type: z.literal(MessageType.User), time: born, text: z.string() });
const synthetic = z.strictObject({ ...base, type: z.literal(MessageType.Synthetic), time: born, text: z.string(), description: z.string().optional() });
const assistant = z.strictObject({
  ...base,
  type: z.literal(MessageType.Assistant),
  time: z.strictObject({ created: moment, firstToken: moment.optional(), streamed: moment.optional(), completed: moment }),
  agent: z.string(),
  model,
  content: z.array(z.discriminatedUnion("type", [text, reasoning, tool])).min(1),
  finish: z.string().optional(),
  rawFinish: z.string().optional(),
  native: record.optional(),
  cost: z.number().optional(),
  tokens: tokens.optional(),
  error: error.optional(),
});
const compaction = z.strictObject({
  ...base,
  type: z.literal(MessageType.Compaction),
  time: born,
  status: z.literal(CompactionStatus),
  reason: z.enum(["auto", "manual"]),
  summary: z.string(),
  model: model.optional(),
  cost: z.number().optional(),
  tokens: tokens.optional(),
});

const MESSAGE = z.discriminatedUnion("type", [user, synthetic, assistant, compaction]);

export type StoredMessage = Readonly<Record<string, unknown>> & { readonly id: string; readonly type: MessageType };

/** The value as a stored message, or null when it is anything else. */
export function storedMessage(value: unknown): StoredMessage | null {
  const checked = MESSAGE.safeParse(value);
  return checked.success ? (checked.data as StoredMessage) : null;
}
