const HEADERS = { "content-type": "text/event-stream" };
const USAGE = { input_tokens: 0, output_tokens: 0 };
const MESSAGE = { id: "msg_local", type: "message", role: "assistant", model: "local", content: [], stop_reason: null, stop_sequence: null, usage: USAGE };

const EVENTS = [
  { type: "message_start", message: MESSAGE },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: USAGE },
  { type: "message_stop" },
];

const frame = (event: { readonly type: string }): string => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

/** An answer of the model made here, which ends the turn: with it set, the request does not leave. */
export function localEnd(): Response {
  return new Response(EVENTS.map(frame).join(""), { status: 200, headers: HEADERS });
}
