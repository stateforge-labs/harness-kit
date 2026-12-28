import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { liveEvents } from "../../../src/agent/live.ts";
import type { AgentEvent } from "../../../src/agent/types.ts";
import { REDACTED, redactor } from "../../../src/core/redact.ts";
import type { ToolOutcome } from "../../../src/core/run.ts";

const KEY = `test-key-${randomUUID()}`;
const HALF = Math.floor(KEY.length / 2);

const piece = (block: number, text: string): AgentEvent => ({ kind: "text-delta", block, text });
const whole = (text: string): AgentEvent => ({ kind: "text", text });
const tool = (id: string): AgentEvent => ({ kind: "tool", id, name: "Read", class: "read", target: null });
const ended = (id: string, outcome: ToolOutcome): AgentEvent => ({ kind: "tool-end", id, outcome });
const refused = (id: string): AgentEvent => ({ kind: "refused", id, tool: "Read", source: "hook", reason: "no", text: null });

function played(events: readonly AgentEvent[], endsCalls = true): AgentEvent[] {
  const live = liveEvents({ secrets: [KEY], redact: redactor([KEY]), endsCalls });
  return [...events.flatMap((event) => live.take(event)), ...live.end()];
}

describe("the pieces of a text", () => {
  test("come before the text, numbered from 1, whatever number the engine gave", () => {
    expect(played([piece(7, "a"), piece(7, "b"), whole("ab"), piece(9, "c"), whole("c")])).toEqual([piece(1, "a"), piece(1, "b"), whole("ab"), piece(2, "c"), whole("c")]);
  });

  test("a secret split over two pieces is cut", () => {
    const text = `the key is ${KEY} and no more`;
    const events = played([piece(1, "the key is "), piece(1, KEY.slice(0, HALF)), piece(1, KEY.slice(HALF)), piece(1, " and no more"), whole(text)]);
    const joined = events.flatMap((event) => (event.kind === "text-delta" ? [event.text] : [])).join("");
    expect(joined).toBe(`the key is ${REDACTED} and no more`);
  });

  test("what looked like the start of a secret comes with the end of the text", () => {
    const start = KEY.slice(0, HALF);
    expect(played([piece(1, `see ${start}`), whole(`see ${start}`)])).toEqual([piece(1, "see "), piece(1, start), whole(`see ${start}`)]);
  });

  test("a block that was given up keeps its number, and what was held of it is never told", () => {
    expect(played([piece(1, `half ${KEY.slice(0, HALF)}`), piece(2, "again"), whole("again")])).toEqual([piece(1, "half "), piece(2, "again"), whole("again")]);
  });

  test("a text that does not begin with its pieces is told again as a new block", () => {
    expect(played([piece(1, "  a"), whole("a")])).toEqual([piece(1, "  a"), piece(2, "a"), whole("a")]);
  });

  test("a text without pieces is told as it was", () => {
    expect(played([whole("a")])).toEqual([whole("a")]);
  });
});

describe("the end of a tool call", () => {
  test("is told once, the first one that is heard", () => {
    expect(played([tool("a"), ended("a", "done"), ended("a", "failed")])).toEqual([tool("a"), ended("a", "done")]);
  });

  test("a refused call ends as refused", () => {
    expect(played([tool("a"), refused("a"), ended("a", "failed")])).toEqual([tool("a"), refused("a"), ended("a", "refused")]);
  });

  test("a refusal that is heard before its call ends the call as soon as it is told", () => {
    expect(played([refused("a"), tool("a"), ended("a", "failed")])).toEqual([refused("a"), tool("a"), ended("a", "refused")]);
  });

  test("a refusal after the end, from a hook that denies what already ran, changes no end", () => {
    expect(played([tool("a"), ended("a", "done"), refused("a"), ended("a", "done")])).toEqual([tool("a"), ended("a", "done"), refused("a")]);
    expect(played([tool("a"), ended("a", "failed"), refused("a")])).toEqual([tool("a"), ended("a", "failed"), refused("a")]);
  });

  test("an end and a refusal of what already ran, both heard before the call, end it as it ended", () => {
    expect(played([ended("a", "done"), refused("a"), tool("a")])).toEqual([refused("a"), tool("a"), ended("a", "done")]);
  });

  test("an end without a call is not told", () => {
    expect(played([ended("helper", "done")])).toEqual([]);
  });

  test("a call that is open when the run ends has failed, in the order of the calls", () => {
    expect(played([tool("a"), tool("b"), tool("c"), ended("b", "done")])).toEqual([tool("a"), tool("b"), tool("c"), ended("b", "done"), ended("a", "failed"), ended("c", "failed")]);
  });

  test("a harness that says it gives no ends gets none added", () => {
    expect(played([tool("a"), refused("a")], false)).toEqual([tool("a"), refused("a")]);
  });
});
