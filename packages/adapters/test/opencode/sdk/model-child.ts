// A child that speaks the protocol in memory and asks before every model request, as the real one does.
import { piecesOf } from "../../../src/opencode/engines/sdk/pieces.ts";
import type { ChildMessage, ParentMessage } from "../../../src/opencode/engines/sdk/protocol.ts";
import { fakeChild, type FakeChild } from "./fake-child.ts";

export const FINISH = "StructuredOutput";
const COUNTS = { input: 10, output: 2, reasoning: 1, cache: { read: 0, write: 0 } };
const NOTHING = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };

export const event = (id: string, name: string, data: Record<string, unknown>): ChildMessage => ({ type: "event", event: name, data: { assistantMessageID: id, ...data } as never });
export const words = (id: string, text: string): ChildMessage[] => [event(id, "session.step.started", { model: { id: "stand-in-model" } }), event(id, "session.text.ended", { text }), event(id, "session.step.ended", { tokens: COUNTS })];
export const wordsInPieces = (id: string, pieces: readonly string[]): ChildMessage[] => {
  const [started, ...rest] = words(id, pieces.join(""));
  return [started as ChildMessage, ...pieces.map((delta, ordinal) => event(id, "session.text.delta", { ordinal, delta })), ...rest];
};
/** What the library reports for the answer the child made itself: an empty text and no token. */
export const localAnswer = (id: string): ChildMessage[] => [event(id, "session.step.started", { model: { id: "stand-in-model" } }), event(id, "session.text.ended", { text: "" }), event(id, "session.step.ended", { tokens: NOTHING })];

const record = (message: unknown): ChildMessage[] => piecesOf(JSON.stringify(message)).map((piece) => ({ type: "record", ...piece }));
const asked = (id: string) => ({ id, type: "user", time: { created: 1 }, text: "go" });
const answered = (id: string) => ({ id, type: "assistant", time: { created: 2, completed: 3 }, agent: "build", model: { id: "m1", providerID: "account" }, content: [{ type: "text", text: "done" }] });

export interface Call {
  readonly name: string;
  readonly input?: unknown;
}

/** One turn of the model: the calls it asks for, the words it says, or the words it says in pieces. */
export type Turn = readonly Call[] | string | { readonly pieces: readonly string[] };

/** A child that asks before every model request, as the real one does, and plays `turns`. */
export function modelChild(turns: readonly Turn[]) {
  let turn = 0;
  let asks = 0;
  let open = 0;
  let keep = false;
  const order: string[] = [];
  let restoring = "";
  const keeping = (child: FakeChild, message: { readonly id: string }): void => {
    if (!keep) return;
    record(message).forEach(child.say);
    order.push(message.id);
    child.say({ type: "saved", order: [...order] });
  };
  const request = (child: FakeChild): void => child.say({ type: "request", ask: (asks += 1), retry: false });
  const end = (child: FakeChild): void => {
    keeping(child, answered(`msg_answer_${order.length}`));
    child.say({ type: "ended" });
  };
  const play = (child: FakeChild, send: boolean): void => {
    turn += 1;
    const id = `msg_${turn}`;
    const played = turns[turn - 1] ?? "done";
    if (!send) {
      localAnswer(id).forEach(child.say);
      end(child);
    } else if (typeof played === "string") {
      words(id, played).forEach(child.say);
      end(child);
    } else if ("pieces" in played) {
      wordsInPieces(id, played.pieces).forEach(child.say);
      end(child);
    } else {
      open = played.length;
      played.forEach((call, index) => {
        child.say(event(id, "session.tool.input.started", { id: `c${turn}-${index}`, name: call.name }));
        child.say(event(id, "session.tool.called", { id: `c${turn}-${index}`, input: call.input ?? {} }));
      });
      played.forEach((call, index) => child.say({ type: "tool_call", ask: turn * 100 + index, name: call.name, callId: `c${turn}-${index}`, input: (call.input ?? {}) as never }));
    }
  };
  return fakeChild((message: ParentMessage, child) => {
    if (message.type === "restore") {
      restoring += message.piece;
      if (message.more) return;
      order.push((JSON.parse(restoring) as { id: string }).id);
      restoring = "";
    }
    if (message.type === "init") {
      keep = message.keep;
      child.say({ type: "ready", tools: message.tools.map((tool) => tool.name), session: "ses_1" });
    }
    if (message.type === "prompt") {
      keeping(child, asked(`msg_asked_${order.length}`));
      request(child);
    }
    if (message.type === "go") play(child, message.send);
    if (message.type === "answer" && (open -= 1) === 0) {
      words(`msg_${turn}`, "").slice(2).forEach(child.say);
      request(child);
    }
    if (message.type === "close") child.exit(0);
  });
}

