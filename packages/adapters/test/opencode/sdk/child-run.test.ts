import { beforeEach, describe, expect, test } from "bun:test";
import { GUARDS } from "../../../src/opencode/engines/sdk/child/guards.ts";
import { runChild } from "../../../src/opencode/engines/sdk/child/run.ts";
import type { ChildMessage, InitMessage, ParentMessage } from "../../../src/opencode/engines/sdk/protocol.ts";
import { ENTRY, fake, SESSION } from "./fake-library.ts";

const TOOL = "mcp__s__count";
const INIT: InitMessage = {
  type: "init",
  entry: ENTRY,
  key: "k",
  baseUrl: "http://127.0.0.1:1/v1",
  model: "m1",
  instructions: "be brief",
  tools: [{ name: TOOL, description: "Counts.", inputSchema: { type: "object" } }],
  cwd: "/w",
  configDir: "/c",
  keep: false,
  restore: null,
  effort: null,
};

/** The child loop with its three ends in memory. */
function child() {
  const written: ChildMessage[] = [];
  const exits: number[] = [];
  const listeners = new Map<string, (chunk: string) => void>();
  let woken: () => void = () => {};
  const wake = (): void => woken();
  runChild(
    {
      input: { setEncoding: () => undefined, on: (event: string, listener: (chunk: string) => void) => listeners.set(event, listener) },
      write: (line) => {
        written.push(JSON.parse(line) as ChildMessage);
        wake();
      },
      release: (code) => {
        exits.push(code);
        wake();
      },
      exit: (code) => {
        exits.push(code);
        wake();
      },
    },
    GUARDS,
  );
  const until = async (done: () => boolean): Promise<void> => {
    while (!done()) {
      await new Promise<void>((resolve) => {
        woken = resolve;
      });
    }
  };
  return {
    written,
    exits,
    say: (message: ParentMessage) => listeners.get("data")?.(`${JSON.stringify(message)}\n`),
    raw: (chunk: string) => listeners.get("data")?.(chunk),
    end: () => listeners.get("end")?.(""),
    wrote: async (type: ChildMessage["type"]) => {
      await until(() => written.some((message) => message.type === type));
      return written.find((message) => message.type === type) as ChildMessage;
    },
    exited: () => until(() => exits.length > 0),
  };
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function ready() {
  const run = child();
  run.say(INIT);
  await run.wrote("ready");
  return run;
}

beforeEach(() => fake.reset());

const records = (run: ReturnType<typeof child>): unknown[] => {
  let held = "";
  return run.written.flatMap((message) => {
    if (message.type !== "record") return [];
    held += message.piece;
    if (message.more) return [];
    const whole = JSON.parse(held) as unknown;
    held = "";
    return [whole];
  });
};
const saves = (run: ReturnType<typeof child>): readonly ChildMessage[] => run.written.filter((message) => message.type === "saved");
const types = (run: ReturnType<typeof child>): readonly string[] => run.written.map((message) => message.type);
const succeeded = (): void => fake.emit({ type: "session.execution.succeeded", data: { sessionID: SESSION } });

describe("what the child keeps of the session", () => {
  test("without a store to keep it in, nothing is exported", async () => {
    fake.messages = [{ id: "msg_1" }];
    const run = await ready();
    run.say({ type: "prompt", text: "go" });
    succeeded();
    await run.wrote("ended");
    expect(types(run)).toEqual(["ready", "ended"]);
  });

  test("at the end of a turn only what is new goes to the parent, one message at a time, before the end", async () => {
    fake.messages = [{ id: "msg_1", text: "a" }];
    const run = child();
    run.say({ ...INIT, keep: true });
    await run.wrote("ready");
    run.say({ type: "prompt", text: "go" });
    succeeded();
    await run.wrote("ended");
    expect(types(run)).toEqual(["ready", "record", "saved", "ended"]);
    fake.messages = [{ id: "msg_1", text: "a" }, { id: "msg_2", text: "b" }];
    run.say({ type: "prompt", text: "more" });
    succeeded();
    await settle();
    await settle();
    expect(records(run)).toEqual([{ id: "msg_1", text: "a" }, { id: "msg_2", text: "b" }]);
    expect(saves(run).at(-1)).toEqual({ type: "saved", order: ["msg_1", "msg_2"] });
  });

  test("a failed turn is kept before it is told", async () => {
    fake.messages = [{ id: "msg_1" }];
    const run = child();
    run.say({ ...INIT, keep: true });
    await run.wrote("ready");
    run.say({ type: "prompt", text: "go" });
    fake.emit({ type: "session.execution.failed", data: { sessionID: SESSION, error: { message: "boom" } } });
    await run.wrote("failed");
    expect(types(run)).toEqual(["ready", "record", "saved", "failed"]);
  });

  test("a session that cannot be exported ends the run", async () => {
    fake.exportFails = true;
    const run = child();
    run.say({ ...INIT, keep: true });
    await run.wrote("ready");
    run.say({ type: "prompt", text: "go" });
    succeeded();
    expect(await run.wrote("failed")).toMatchObject({ reason: "export" });
  });

  test("a message longer than one line goes in pieces", async () => {
    const long = "x".repeat(9_000_000);
    fake.messages = [{ id: "msg_1", text: long }];
    const run = child();
    run.say({ ...INIT, keep: true });
    await run.wrote("ready");
    run.say({ type: "prompt", text: "go" });
    succeeded();
    await run.wrote("ended");
    expect(run.written.filter((message) => message.type === "record").length).toBeGreaterThan(1);
    expect(records(run)).toEqual([{ id: "msg_1", text: long }]);
  });

  const VARIANT = { providerID: "account", id: INIT.model, variant: "high" };

  test("a word of effort is the variant of the model the session is made with, and of the one it is taken up with", async () => {
    const fresh = child();
    fresh.say({ ...INIT, effort: "high" });
    await fresh.wrote("ready");
    expect(fake.asked).toMatchObject([{ model: VARIANT }]);
    fake.reset();
    const resumed = child();
    resumed.say({ ...INIT, effort: "high", restore: { id: "ses_old" } });
    await resumed.wrote("ready");
    expect(fake.imported).toEqual([{ info: { id: "ses_old", model: VARIANT }, messages: [] }]);
  });

  test("a restored session is imported whole, in place of a new one, and is not sent back", async () => {
    const run = child();
    const info = { id: "ses_old" };
    const whole = JSON.stringify({ id: "msg_1", text: "earlier" });
    run.say({ type: "restore", piece: whole.slice(0, 5), more: true });
    run.say({ type: "restore", piece: whole.slice(5), more: false });
    run.say({ ...INIT, keep: true, restore: info });
    expect(await run.wrote("ready")).toMatchObject({ session: "ses_old" });
    expect(fake.imported).toEqual([{ info, messages: [{ id: "msg_1", text: "earlier" }] }]);
    expect(fake.created).toBe(0);
    run.say({ type: "prompt", text: "go" });
    fake.emit({ type: "session.execution.succeeded", data: { sessionID: "ses_old" } });
    await run.wrote("ended");
    expect(records(run)).toEqual([]);
    expect(saves(run)).toEqual([{ type: "saved", order: ["msg_1"] }]);
  });

  test("a restore line after the init, or one that is no message, ends the child", async () => {
    for (const line of [{ type: "restore", piece: "{", more: false } as const, null]) {
      fake.reset();
      const run = line === null ? await ready() : child();
      run.say(line ?? { type: "restore", piece: "{}", more: false });
      expect(await run.wrote("failed")).toMatchObject({ reason: "protocol" });
    }
  });
});

describe("the loop of the child", () => {
  test("says ready with exactly the tools of the run, once the plugins are up", async () => {
    const run = child();
    run.say(INIT);
    expect(run.written).toEqual([]);
    expect(await run.wrote("ready")).toEqual({ type: "ready", tools: [TOOL], session: expect.any(String) });
    expect(fake.prompts).toEqual([]);
  });

  test("a plugin that did not start ends the run before any prompt", async () => {
    fake.pluginFails = true;
    const run = child();
    run.say(INIT);
    expect(await run.wrote("failed")).toMatchObject({ reason: "start" });
    run.say({ type: "prompt", text: "go" });
    expect(run.written.map((message) => message.type)).toEqual(["failed"]);
    expect(fake.prompts).toEqual([]);
    expect(fake.closed).toBe(1);
  });

  test("forwards the events of its session and says how the execution ended", async () => {
    const run = await ready();
    run.say({ type: "prompt", text: "go" });
    fake.emit({ type: "session.step.ended", data: { sessionID: "other" } });
    fake.emit({ type: "session.reasoning.delta", data: { sessionID: SESSION, delta: "a thought" } });
    fake.emit({ type: "session.text.delta", data: { sessionID: SESSION, delta: "a piece" } });
    fake.emit({ type: "session.step.ended", data: { sessionID: SESSION, n: 1 } });
    fake.emit({ type: "session.execution.succeeded", data: { sessionID: SESSION } });
    await run.wrote("ended");
    expect(run.written.slice(1)).toEqual([{ type: "event", event: "session.text.delta", data: { sessionID: SESSION, delta: "a piece" } }, { type: "event", event: "session.step.ended", data: { sessionID: SESSION, n: 1 } }, { type: "ended" }]);
    expect(fake.prompts).toEqual(["go"]);
  });

  test("a failed execution carries the error of the library", async () => {
    const run = await ready();
    fake.emit({ type: "session.execution.failed", data: { sessionID: SESSION, error: { type: "provider.auth", message: "no", status: 401 } } });
    expect(await run.wrote("failed")).toEqual({ type: "failed", reason: "execution", message: "no", error: { type: "provider.auth", message: "no", status: 401 } });
  });

  test("a call goes to the parent, and its answer back to the library", async () => {
    const run = await ready();
    const answered = fake.tools.get(TOOL)?.execute({ a: 1 }, { id: "c1", signal: new AbortController().signal });
    expect(await run.wrote("tool_call")).toEqual({ type: "tool_call", ask: 1, name: TOOL, callId: "c1", input: { a: 1 } });
    run.say({ type: "answer", ask: 1, ok: true, content: [{ type: "text", text: "counted" }, { type: "file", mime: "image/png", data: "AA==" }] });
    expect(await answered).toEqual({ content: [{ type: "text", text: "counted" }, { type: "file", uri: "data:image/png;base64,AA==", mime: "image/png" }], metadata: { truncated: false } });
    const refused = fake.tools.get(TOOL)?.execute({}, { id: "c2", signal: new AbortController().signal });
    run.say({ type: "answer", ask: 2, ok: false, content: [{ type: "text", text: "not here" }] });
    expect(refused).rejects.toThrow("not here");
    const empty = fake.tools.get(TOOL)?.execute({}, { id: "c3", signal: new AbortController().signal });
    run.say({ type: "answer", ask: 3, ok: true, content: [{ type: "text", text: "nothing" }] });
    expect(await empty).toEqual({ content: [{ type: "text", text: "nothing" }], metadata: { truncated: false } });
  });

  test("a call the user stops is rejected without an answer, and the parent is told", async () => {
    const run = await ready();
    const stop = new AbortController();
    const answered = fake.tools.get(TOOL)?.execute({}, { id: "c1", signal: stop.signal });
    stop.abort();
    expect(answered).rejects.toThrow("stopped");
    expect(await run.wrote("cancel_call")).toEqual({ type: "cancel_call", ask: 1 });
  });

  test("an interrupt reaches the library", async () => {
    const run = await ready();
    run.say({ type: "interrupt" });
    await settle();
    expect(fake.interrupts).toBe(1);
  });

  test("the end of the input, and close, shut the library and end the child", async () => {
    for (const stop of [(run: ReturnType<typeof child>) => run.end(), (run: ReturnType<typeof child>) => run.say({ type: "close" })]) {
      fake.reset();
      const run = await ready();
      stop(run);
      await run.exited();
      expect(run.exits).toEqual([0]);
      expect(fake.closed).toBe(1);
    }
  });

  test("an event stream that breaks or ends by itself is told once as a failure", async () => {
    for (const how of ["throws", "ends"] as const) {
      fake.reset();
      const run = await ready();
      run.say({ type: "prompt", text: "go" });
      fake.breakStream(how);
      expect(await run.wrote("failed")).toMatchObject({ reason: "stream" });
      fake.breakStream(how);
      await settle();
      expect(run.written.filter((message) => message.type === "failed")).toHaveLength(1);
    }
  });

  test("the stream that our own close ends is no failure", async () => {
    const run = await ready();
    run.say({ type: "close" });
    await run.exited();
    await settle();
    expect(run.written.map((message) => message.type)).toEqual(["ready"]);
  });

  test("a stream that breaks while the library still starts is told too", async () => {
    fake.pluginsNeverLoad = true;
    const run = child();
    run.say(INIT);
    await fake.looked;
    fake.breakStream("ends");
    expect(await run.wrote("failed")).toMatchObject({ reason: "stream" });
  });

  test("takes the next prompt once the one before has ended, and no prompt while one runs", async () => {
    const run = await ready();
    for (const text of ["one", "two"]) {
      const ends = run.written.filter((message) => message.type === "ended").length;
      run.say({ type: "prompt", text });
      await settle();
      fake.emit({ type: "session.execution.succeeded", data: { sessionID: SESSION } });
      while (run.written.filter((message) => message.type === "ended").length === ends) await settle();
    }
    expect(fake.prompts).toEqual(["one", "two"]);
    run.say({ type: "prompt", text: "three" });
    run.say({ type: "prompt", text: "while it runs" });
    expect(await run.wrote("failed")).toMatchObject({ reason: "protocol" });
  });

  test("a broken line, a second init and a prompt before ready end the child as failed", async () => {
    const breaks = [(run: ReturnType<typeof child>) => run.raw("nonsense\n"), (run: ReturnType<typeof child>) => run.say({ type: "prompt", text: "early" }), (run: ReturnType<typeof child>) => (run.say(INIT), run.say(INIT))];
    for (const breaking of breaks) {
      fake.reset();
      const run = child();
      breaking(run);
      await run.exited();
      expect(run.exits).toEqual([1]);
      expect(run.written[0]).toMatchObject({ type: "failed", reason: "protocol" });
      expect(fake.prompts).toEqual([]);
    }
  });
});
