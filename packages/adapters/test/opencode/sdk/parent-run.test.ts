import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentTree } from "../../../src/agent/constants.ts";
import { openCodeSdkEngine } from "../../../src/opencode/engines/sdk/engine.ts";
import type { ChildMessage } from "../../../src/opencode/engines/sdk/protocol.ts";
import { fakeFs } from "../../../src/testing/fake-fs.ts";
import { fakeClock } from "../../../src/testing/fake-clock.ts";
import { fakeChild, type FakeChild } from "./fake-child.ts";
import { collected, countingTools, KEY, runInput, TOOL, type InputParts } from "./run-input.ts";

const MESSAGE = "msg_1";
const READY: ChildMessage = { type: "ready", tools: [TOOL], session: "ses_1" };
const event = (name: string, data: Record<string, string | number | object>): ChildMessage => ({ type: "event", event: name, data: { assistantMessageID: MESSAGE, ...data } as never });

const ANSWERED: readonly ChildMessage[] = [
  event("session.step.started", { model: { id: "stand-in-model", providerID: "account" } }),
  event("session.text.ended", { text: `done with ${KEY}` }),
  event("session.step.ended", { tokens: { input: 100, output: 7, reasoning: 3, cache: { read: 30, write: 20 } } }),
  { type: "ended" },
];

/** A child that is ready at once and, asked to run, says `said`. */
const saying = (said: readonly ChildMessage[] = ANSWERED) =>
  fakeChild((message, child) => {
    if (message.type === "init") child.say(READY);
    if (message.type === "prompt") said.forEach((one) => child.say(one));
    if (message.type === "close") child.exit(0);
  });

async function running(child: FakeChild, parts: InputParts = {}, tools = countingTools()) {
  const run = openCodeSdkEngine({ launch: child.launch, tools: tools.open }).start(runInput(parts));
  return { run, tools, events: collected(run.events) };
}

async function finished(child: FakeChild, parts: InputParts = {}, tools = countingTools()) {
  const started = await running(child, parts, tools);
  const result = await started.run.done;
  return { ...started, result, events: await started.events };
}

describe("a run of the parent with a child in memory", () => {
  test("starts the child, sends the prompt once it is ready and gives the answer with its usage", async () => {
    const child = saying();
    const { result, events, tools, run } = await finished(child);
    const usage = { turn: 1, model: "stand-in-model", input: 100, cacheWrite: 20, cacheRead: 30, output: 10 };
    expect(result).toEqual({ ok: true, value: { output: { text: "done with [redacted]", output: null, sessionId: null, checkpoint: null, turns: 1, usage: [usage], model: "stand-in-model" }, stderrTail: "" } });
    expect(events).toEqual([{ kind: "started", engine: "sdk" }, { kind: "session", id: "ses_1" as never, checkpoint: null }, { kind: "turn", n: 1 }, { kind: "text", text: "done with [redacted]" }, { kind: "usage", ...usage }]);
    expect(child.heard.map((message) => message.type)).toEqual(["init", "prompt", "close"]);
    expect([child.kills > 0, run.tree?.(), tools.closed]).toEqual([true, AgentTree.Gone, 1]);
  });

  test("the key travels in the first line, and nothing secret is in the environment or the arguments", async () => {
    const child = saying();
    await finished(child);
    expect(child.heard[0]).toMatchObject({ type: "init", key: KEY, baseUrl: "http://127.0.0.1:9/v1", model: "stand-in-model", instructions: "be brief", cwd: "/work", configDir: "/config", tools: [{ name: TOOL }] });
    const [request] = child.requests;
    expect(request?.command).toBe("/opt/node");
    expect(request?.args).toHaveLength(1);
    expect(request?.args[0]).toEndWith("/sdk/child/main.ts");
    expect(request?.cwd).toBe("/work");
    expect(request?.env).toEqual({ HOME: "/home-of-run" });
  });

  test("a call of our tool is answered, and the events name it without its prefix", async () => {
    const child = fakeChild((message, fake) => {
      if (message.type === "init") fake.say(READY);
      if (message.type === "prompt") {
        fake.say(event("session.tool.input.started", { id: "c1", name: TOOL }));
        fake.say(event("session.tool.called", { id: "c1", input: { n: 1 } }));
        fake.say({ type: "tool_call", ask: 7, name: TOOL, callId: "c1", input: { n: 1 } });
      }
      if (message.type === "answer") ANSWERED.forEach((one) => fake.say(one));
      if (message.type === "close") fake.exit(0);
    });
    const { result, events, tools } = await finished(child);
    expect(tools.calls).toEqual([{ name: TOOL, input: { n: 1 } }]);
    expect(child.heard).toContainEqual({ type: "answer", ask: 7, ok: true, content: [{ type: "text", text: "counted" }] });
    expect(events.filter((one) => one.kind === "tool")).toEqual([{ kind: "tool", id: "c1", name: "count", server: "counter", class: expect.any(String) as never, target: null }]);
    expect(events.filter((one) => one.kind === "turn")).toHaveLength(1);
    expect(result.ok).toBe(true);
  });

  test("a child that offers other tools than ours gets no prompt and is killed", async () => {
    for (const tools of [[TOOL, "shell"], ["shell"], []]) {
      const child = fakeChild((message, fake) => message.type === "init" && fake.say({ type: "ready", tools, session: "ses_1" }));
      const { result } = await finished(child);
      expect(result).toMatchObject({ ok: false, failure: { kind: "unavailable" } });
      expect(child.heard.map((message) => message.type)).toEqual(["init"]);
      expect(child.kills).toBeGreaterThan(0);
    }
  });

  test("a call for a name that is not ours reaches no server and ends the run", async () => {
    const child = saying([{ type: "tool_call", ask: 1, name: "shell", callId: "c1", input: {} }]);
    const { result, tools } = await finished(child);
    expect(result).toMatchObject({ ok: false, failure: { kind: "unparsable" } });
    expect(tools.calls).toEqual([]);
    expect(child.heard.map((message) => message.type)).toEqual(["init", "prompt"]);
    expect(child.kills).toBeGreaterThan(0);
  });

  test("rubbish, an unknown type, a line over the limit and a message out of place end the run and kill the child", async () => {
    const lies: ((child: FakeChild) => void)[] = [
      (child) => child.raw("nonsense\n"),
      (child) => child.raw('{"type":"surprise"}\n'),
      (child) => child.raw("x".repeat(17 * 1024 * 1024)),
      (child) => child.say(READY),
    ];
    for (const lie of lies) {
      const child = fakeChild((message, fake) => {
        if (message.type === "init") fake.say(READY);
        if (message.type === "prompt") lie(fake);
      });
      const { result, tools } = await finished(child);
      expect(result).toMatchObject({ ok: false, failure: { kind: "unparsable" } });
      expect(tools.calls).toEqual([]);
      expect(child.kills).toBeGreaterThan(0);
    }
    for (const early of [{ type: "ended" }, { type: "tool_call", ask: 1, name: TOOL, callId: "c", input: {} }] as const) {
      const child = fakeChild((message, fake) => message.type === "init" && fake.say(early));
      const { result, tools } = await finished(child);
      expect(result).toMatchObject({ ok: false, failure: { kind: "unparsable" } });
      expect(tools.calls).toEqual([]);
    }
  });

  test("a child that dies in the middle ends the run with what it wrote to stderr, without the key", async () => {
    const child = fakeChild((message, fake) => {
      if (message.type === "init") fake.say(READY);
      if (message.type === "prompt") {
        fake.stderr = `boom ${KEY}`;
        fake.exit(3);
      }
    });
    const { result } = await finished(child);
    expect(result).toMatchObject({ ok: false, failure: { kind: "exit", code: 3, signal: null, stderrTail: "boom [redacted]" } });
  });

  test("what the child calls a failure is the failure of the run", async () => {
    const failures = [
      { reason: "start", kind: "unavailable" },
      { reason: "foreign-request", kind: "unavailable" },
      { reason: "stream", kind: "exit" },
      { reason: "protocol", kind: "unparsable" },
      { reason: "execution", kind: "exit" },
      { reason: "interrupted", kind: "exit" },
    ] as const;
    for (const { reason, kind } of failures) {
      const child = saying([{ type: "failed", reason, message: `it broke, ${KEY}`, error: null }]);
      const { result } = await finished(child);
      expect(result).toMatchObject({ ok: false, failure: { kind } });
      expect(JSON.stringify(result)).not.toContain(KEY);
    }
  });

  test("a child that cannot be started is a failure, and the tools are closed", async () => {
    const tools = countingTools();
    const run = openCodeSdkEngine({
      launch: () => {
        throw new Error("no such program");
      },
      tools: tools.open,
    }).start(runInput());
    expect(await run.done).toMatchObject({ ok: false, failure: { kind: "unavailable", reason: "spawn-failed" } });
    expect(tools.closed).toBe(1);
  });
});

describe("the servers of a run", () => {
  test("one that cannot be reached ends the run as tool-server-failed, with no child started", async () => {
    const child = fakeChild();
    const endpoint = { name: "counter", url: "http://127.0.0.1:1/mcp", bearer: null, allow: [] };
    const run = openCodeSdkEngine({ launch: child.launch }).start(runInput({ options: { tools: { builtins: "off", mcp: [endpoint], settings: "none" } } }));
    expect(await run.done).toMatchObject({ ok: false, failure: { kind: "tool-server-failed", server: "counter" } });
    expect(child.requests).toEqual([]);
  });

  test("an answer too long for a line of the protocol is told to the model, and the call stays as good as it was", async () => {
    for (const ok of [true, false]) {
      const child = fakeChild((message, fake) => {
        if (message.type === "init") fake.say(READY);
        if (message.type === "prompt") fake.say({ type: "tool_call", ask: 1, name: TOOL, callId: "c1", input: {} });
        if (message.type === "answer") ANSWERED.forEach((one) => fake.say(one));
        if (message.type === "close") fake.exit(0);
      });
      await finished(child, {}, countingTools({ ok, content: [{ type: "text", text: "x".repeat(17 * 1024 * 1024) }] }));
      const answer = child.heard.find((message) => message.type === "answer");
      expect(answer).toMatchObject({ ok, content: [{ type: "text" }] });
      expect(JSON.stringify(answer)).toContain("too large");
      expect(JSON.stringify(answer).length).toBeLessThan(1000);
    }
  });
});

describe("a call the child gives up", () => {
  test("is cancelled by the parent, which answers it no more", async () => {
    let gaveUp: () => void = () => {};
    const cancelledCall = new Promise<void>((resolve) => (gaveUp = resolve));
    const tools = countingTools();
    const holding: typeof tools.open = async (input, signal) => {
      const opened = await tools.open(input, signal);
      if (!opened.ok) return opened;
      const call = (_name: string, _input: unknown, stop: AbortSignal) =>
        new Promise<never>((_resolve, reject) => stop.addEventListener("abort", () => (gaveUp(), reject(new Error("stopped")))));
      return { ok: true, value: { ...opened.value, call } };
    };
    const child = fakeChild((message, fake) => {
      if (message.type === "init") fake.say(READY);
      if (message.type === "prompt") {
        fake.say({ type: "tool_call", ask: 1, name: TOOL, callId: "c1", input: {} });
        fake.say({ type: "cancel_call", ask: 1 });
      }
      if (message.type === "close") fake.exit(0);
    });
    const run = openCodeSdkEngine({ launch: child.launch, tools: holding }).start(runInput());
    await cancelledCall;
    child.say({ type: "ended" });
    expect((await run.done).ok).toBe(true);
    expect(child.heard.map((message) => message.type)).toEqual(["init", "prompt", "close"]);
  });
});

describe("the end of a run that does not come by itself", () => {
  test("a cancel interrupts, waits for the child to say so, and closes it", async () => {
    const child = fakeChild((message, fake) => {
      if (message.type === "init") fake.say(READY);
      if (message.type === "interrupt") fake.say({ type: "failed", reason: "interrupted", message: "user", error: null });
      if (message.type === "close") fake.exit(0);
    });
    const { run } = await running(child);
    await child.hears("prompt");
    run.cancel();
    expect(await run.done).toMatchObject({ ok: false, failure: { kind: "cancelled" } });
    expect(child.heard.map((message) => message.type)).toEqual(["init", "prompt", "interrupt", "close"]);
    expect(run.tree?.()).toBe(AgentTree.Gone);
  });

  test("whatever throws while the run is talked through, the child is killed and reaped and the tree is told", async () => {
    const child = saying();
    child.tree = AgentTree.Unconfirmed;
    const tools = countingTools();
    const redact = (): string => {
      throw new Error("the redactor failed");
    };
    const run = openCodeSdkEngine({ launch: child.launch, tools: tools.open }).start({ ...runInput(), redact });
    await collected(run.events);
    expect(await run.done).toMatchObject({ ok: false, failure: { kind: "unavailable", reason: "internal-error" } });
    expect([child.kills > 0, run.tree?.(), tools.closed]).toEqual([true, AgentTree.Unconfirmed, 1]);
  });

  test("a child deaf to the interrupt is killed when the grace is over", async () => {
    const clock = fakeClock();
    const child = fakeChild((message, fake) => message.type === "init" && fake.say(READY));
    child.tree = AgentTree.Unconfirmed;
    const { run } = await running(child, { clock });
    await child.hears("prompt");
    run.cancel();
    await child.hears("interrupt");
    expect(child.kills).toBe(0);
    clock.advance(60_000);
    expect(await run.done).toMatchObject({ ok: false, failure: { kind: "cancelled" } });
    expect(child.kills).toBeGreaterThan(0);
    expect(run.tree?.()).toBe(AgentTree.Unconfirmed);
  });

  test("a cancel before ready sends no prompt and kills the child", async () => {
    const child = fakeChild();
    const { run } = await running(child);
    await child.hears("init");
    run.cancel();
    expect(await run.done).toMatchObject({ ok: false, failure: { kind: "cancelled" } });
    expect(child.heard.map((message) => message.type)).toEqual(["init"]);
    expect(child.kills).toBeGreaterThan(0);
  });

  test("a run cancelled before it starts starts no child", async () => {
    const child = fakeChild();
    const { result } = await finished(child, { signal: AbortSignal.abort() });
    expect(result).toMatchObject({ ok: false, failure: { kind: "cancelled" } });
    expect(child.requests).toEqual([]);
  });

  test("a cancel while the tools are still opening starts no child and closes them", async () => {
    const stop = new AbortController();
    const tools = countingTools();
    const open: typeof tools.open = (input, signal) => (stop.abort(), tools.open(input, signal));
    const child = fakeChild();
    const run = openCodeSdkEngine({ launch: child.launch, tools: open }).start(runInput({ signal: stop.signal }));
    expect(await run.done).toMatchObject({ ok: false, failure: { kind: "cancelled" } });
    expect(child.requests).toEqual([]);
    expect(tools.closed).toBe(1);
  });

  test("a cancel while Node is asked its version reaches the question, and no child starts", async () => {
    const stop = new AbortController();
    const heard: boolean[] = [];
    const child = fakeChild();
    const nodeVersion = async (_program: string, _env: unknown, signal: AbortSignal) => {
      stop.abort();
      heard.push(signal.aborted);
      return "";
    };
    const run = openCodeSdkEngine({ launch: child.launch, nodeVersion }).start(runInput({ signal: stop.signal }));
    expect(await run.done).toMatchObject({ ok: false, failure: { kind: "cancelled" } });
    expect(heard).toEqual([true]);
    expect(child.requests).toEqual([]);
  });

  test("a child that never says ready is given up on", async () => {
    const clock = fakeClock();
    const child = fakeChild();
    const { run } = await running(child, { clock });
    await child.hears("init");
    clock.advance(3_600_000);
    expect(await run.done).toMatchObject({ ok: false, failure: { kind: "unavailable", reason: "spawn-failed" } });
    expect(child.kills).toBeGreaterThan(0);
  });

  test("a child that does not leave after close is killed", async () => {
    const clock = fakeClock();
    const child = fakeChild((message, fake) => {
      if (message.type === "init") fake.say(READY);
      if (message.type === "prompt") ANSWERED.forEach((one) => fake.say(one));
    });
    const { run } = await running(child, { clock });
    await child.hears("close");
    expect(child.kills).toBe(0);
    clock.advance(60_000);
    expect((await run.done).ok).toBe(true);
    expect(child.kills).toBeGreaterThan(0);
  });
});

describe("what a run refuses before a child is started", () => {
  const refused = async (parts: InputParts) => {
    const child = fakeChild();
    const { result } = await finished(child, parts);
    expect(child.requests).toEqual([]);
    return result.ok ? null : result.failure;
  };

  test("no model, built-in tools, a Node program that is Bun", async () => {
    expect(await refused({ start: { model: undefined as never } })).toMatchObject({ kind: "invalid-config", field: "model" });
    expect(await refused({ options: { tools: { builtins: "harness-default", mcp: [], settings: "none" } } })).toMatchObject({ kind: "invalid-config", field: "tools.builtins" });
    expect(await refused({ options: { binary: { path: "/bin/bun", runtime: "bun" } } })).toMatchObject({ kind: "invalid-config", field: "binary.path" });
  });

  test("an environment with no key", async () => {
    const child = fakeChild();
    const run = openCodeSdkEngine({ launch: child.launch, tools: countingTools().open }).start({ ...runInput(), env: {}, secrets: [] });
    expect(await run.done).toMatchObject({ ok: false, failure: { kind: "invalid-config", field: "credential.key" } });
    expect(child.requests).toEqual([]);
  });

  test("everything that this engine does not do yet, each by its own name, and never silently", async () => {
    const asked: readonly { readonly start: InputParts["start"]; readonly capability: string }[] = [
      { start: { effort: "high" }, capability: "effort" },
      { start: { limits: { maxBudgetUsd: 1 } }, capability: "max-budget" },
    ];
    for (const { start, capability } of asked) expect(await refused({ start })).toMatchObject({ kind: "unsupported", capability });
    expect(await refused({ start: { harnessOptions: { a: 1 } } })).toMatchObject({ kind: "invalid-config", field: "harnessOptions" });
  });

  test("an effort word for a model that was never measured with it is refused before any child", async () => {
    const asked = [
      { model: "stand-in-model", effort: "high", why: "not-implemented" },
      { model: "claude-opus-4-6", effort: { native: "xhigh" }, why: "harness-limit" },
      { model: "claude-haiku-4-5-20251001", effort: "low", why: "harness-limit" },
      { model: "claude-sonnet-5-6", effort: { native: "ultra" }, why: "harness-limit" },
    ] as const;
    for (const { model, effort, why } of asked) expect(await refused({ start: { model, effort } })).toMatchObject({ kind: "unsupported", capability: "effort", why });
  });

  test("a measured model gets its word to the child, and no word without one", async () => {
    const asked = [
      { start: { model: "claude-sonnet-5-6", effort: { native: "xhigh" } }, sent: "xhigh" },
      { start: { model: "claude-opus-4-6", effort: { native: "max" } }, sent: "max" },
      { start: { model: "claude-sonnet-5-6", effort: "harness-default" }, sent: null },
      { start: { model: "stand-in-model" }, sent: null },
    ] as const;
    for (const { start, sent } of asked) {
      const child = saying();
      await finished(child, { start });
      expect(child.heard.find((message) => message.type === "init")).toMatchObject({ effort: sent });
    }
  });

  test("OpenCode that is not installed where the consumer says", async () => {
    const empty = mkdtempSync(join(tmpdir(), "no-opencode-"));
    const run = openCodeSdkEngine({ installDir: empty, tools: countingTools().open }).start(runInput());
    expect(await run.done).toMatchObject({ ok: false, failure: { kind: "unavailable", reason: "spawn-failed", message: expect.stringContaining("2.5.1") as never } });
    rmSync(empty, { recursive: true, force: true });
  });

  test("a Node that is too old, not measured or unreadable", async () => {
    for (const version of ["v20.19.2", "v22.18.0", "v24.14.9", "v27.0.0", "not a version", ""]) {
      const child = fakeChild();
      const run = openCodeSdkEngine({ launch: child.launch, nodeVersion: async () => version }).start(runInput());
      expect(await run.done).toMatchObject({ ok: false, failure: { kind: "unavailable", message: expect.stringContaining("24.15") as never } });
      expect(child.requests).toEqual([]);
    }
  });

  test("a Node of an accepted version is asked for it once, with its own path", async () => {
    for (const version of ["v24.15.0\n", "v25.0.0", "v26.13.1"]) {
      const asked: string[] = [];
      const child = saying();
      const run = openCodeSdkEngine({ launch: child.launch, tools: countingTools().open, nodeVersion: async (program) => (asked.push(program), version) }).start(runInput());
      expect((await run.done).ok).toBe(true);
      expect(asked).toEqual(["/opt/node"]);
    }
  });

  test("a system-wide OpenCode configuration, which would be read whatever the run says", async () => {
    for (const file of ["/etc/opencode/opencode.json", "/etc/opencode/opencode.jsonc"]) {
      const child = fakeChild();
      const run = openCodeSdkEngine({ launch: child.launch, fs: fakeFs({ files: { [file]: "{}" } }) }).start(runInput());
      expect(await run.done).toMatchObject({ ok: false, failure: { kind: "invalid-config", field: "tools.settings", message: expect.stringContaining(file) as never } });
      expect(child.requests).toEqual([]);
    }
  });

  test("the plan names what a run would start and no secret value", () => {
    const planned = openCodeSdkEngine().describe(runInput());
    expect(planned).toMatchObject({ ok: true, value: { harness: "opencode", engine: "sdk", env: { kind: "closed", set: ["HOME"] }, cwd: { kind: "given" } } });
    expect(JSON.stringify(planned)).not.toContain(KEY);
  });
});
