import { describe, expect, test } from "bun:test";
import { readParentLine } from "../../../src/opencode/engines/sdk/child/check.ts";
import { lineReader } from "../../../src/opencode/engines/sdk/lines.ts";
import { encodeLine, readChildLine } from "../../../src/opencode/engines/sdk/parent-protocol.ts";

const INIT = {
  type: "init",
  entry: "file:///x/index.js",
  key: "k",
  baseUrl: "http://127.0.0.1:1/v1",
  model: "m1",
  instructions: "be brief",
  tools: [{ name: "mcp__s__count", description: "Counts.", inputSchema: { type: "object" } }],
  cwd: "/w",
  configDir: "/c",
  effort: "high",
  keep: true,
  restore: { id: "ses_1" },
} as const;

const FROM_CHILD = [
  { type: "ready", tools: ["a"], session: "s" },
  { type: "tool_call", ask: 1, name: "a", callId: "c1", input: { n: 1 } },
  { type: "event", event: "session.step.ended", data: {} },
  { type: "cancel_call", ask: 1 },
  { type: "request", ask: 1, retry: false },
  { type: "ended" },
  { type: "record", piece: "{", more: true },
  { type: "saved", order: ["msg_1"] },
  { type: "failed", reason: "execution", message: "no", error: { status: 401 } },
  { type: "failed", reason: "start", message: "no", error: null },
];

const FROM_PARENT = [INIT, { ...INIT, restore: null }, { type: "restore", piece: "{}", more: false }, { type: "prompt", text: "go" }, { type: "answer", ask: 1, ok: true, content: [{ type: "text", text: "r" }, { type: "file", mime: "image/png", data: "AA==" }] }, { type: "interrupt" }, { type: "go", ask: 1, send: true }, { type: "close" }];

const BROKEN = ["", "not json", "3", "null", "[]", '{"type":"other"}', '{"tools":[]}'];

describe("the parent reads what the child says", () => {
  test("every message of the child", () => {
    for (const message of FROM_CHILD) expect(readChildLine(JSON.stringify(message))).toEqual(message as never);
  });

  test("nothing else: a broken line, an unknown type, a missing, extra or wrong field", () => {
    const wrong = [...BROKEN, '{"type":"ready"}', '{"type":"ready","tools":[1],"session":"s"}', '{"type":"ready","tools":["a"]}', '{"type":"ended","more":1}', '{"type":"tool_call","ask":"1","name":"a","callId":"c","input":{}}', '{"type":"tool_call","ask":1,"name":"a","callId":"c"}', '{"type":"failed","reason":"odd","message":"m","error":null}'];
    for (const line of [...wrong, ...FROM_PARENT.map((message) => JSON.stringify(message))]) expect({ line, read: readChildLine(line) }).toEqual({ line, read: null });
  });

  test("a written line is one line of JSON", () => {
    expect(encodeLine({ type: "prompt", text: "a\nb" })).toBe('{"type":"prompt","text":"a\\nb"}\n');
  });
});

describe("the child reads what the parent says", () => {
  test("every message of the parent", () => {
    for (const message of FROM_PARENT) expect(readParentLine(JSON.stringify(message))).toEqual(message as never);
  });

  test("nothing else", () => {
    const wrong = [...BROKEN, '{"type":"prompt"}', '{"type":"prompt","text":"a","more":1}', '{"type":"answer","ask":1,"ok":"yes","content":[]}', '{"type":"answer","ask":1,"ok":true,"content":[{"type":"audio","data":""}]}', '{"type":"answer","ask":1,"ok":true,"content":[{"type":"text","text":1}]}', '{"type":"answer","ask":1,"ok":true,"content":"r"}', '{"type":"go","ask":1}', '{"type":"go","ask":1,"send":"yes"}', '{"type":"answer","ask":1,"ok":true,"content":[]}', '{"type":"answer","ask":1,"ok":true,"content":[{"type":"file","mime":"application/zip","data":"AA=="}]}', JSON.stringify({ ...INIT, key: 3 }), JSON.stringify({ ...INIT, tools: [{ name: "a*", description: "", inputSchema: {} }] }), JSON.stringify({ ...INIT, tools: [{ name: "", description: "", inputSchema: {} }] })];
    for (const line of [...wrong, ...FROM_CHILD.map((message) => JSON.stringify(message))]) expect({ line, read: readParentLine(line) }).toEqual({ line, read: null });
  });
});

describe("lines of the protocol", () => {
  const collected = (limit: number) => {
    const lines: string[] = [];
    let overflows = 0;
    const feed = lineReader(limit, (line) => lines.push(line), () => {
      overflows += 1;
    });
    return { lines, feed, overflows: () => overflows };
  };

  test("lines come out whole however the chunks are cut", () => {
    const out = collected(10);
    for (const chunk of ["ab", "c\nde\nf", "", "g\n"]) out.feed(chunk);
    expect(out.lines).toEqual(["abc", "de", "fg"]);
    expect(out.overflows()).toBe(0);
  });

  test("a line over the limit is told once, before its end arrives, and nothing is read after it", () => {
    const out = collected(4);
    out.feed("abcd\nabc");
    out.feed("de");
    expect(out.overflows()).toBe(1);
    out.feed("\nok\n");
    expect(out.lines).toEqual(["abcd"]);
    expect(out.overflows()).toBe(1);
  });

  test("a whole line over the limit in one chunk is refused too", () => {
    const out = collected(4);
    out.feed("abcde\nok\n");
    expect(out.lines).toEqual([]);
    expect(out.overflows()).toBe(1);
  });
});
