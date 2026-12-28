// The stored session with the real library: what it holds, and what a fresh child and its model see of it.
import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, AgentStart } from "../../../src/agent/types.ts";
import { secret } from "../../../src/core/secret.ts";
import { OPENCODE_DRIVER } from "../../../src/opencode/driver.ts";
import { openCodeSdkEngine } from "../../../src/opencode/engines/sdk/engine.ts";
import { createRuntime } from "../../../src/runtime/index.ts";
import { fakeTranscriptStore, messagesTextStream, messagesToolUseStream, type FakeTranscriptStore } from "../../../src/testing/index.ts";
import { mcpServer, type McpServerUnderTest } from "../../opencode/sdk/mcp-server.ts";
import { HAS_OPENCODE, NODE_PROGRAM, OPENCODE_DIR } from "./opencode-program.ts";
import { recordingMessagesApi } from "./recording-messages-api.ts";

const KEY = `test-key-${randomUUID()}`;
const BEARER = `test-bearer-${randomUUID()}`;
const INSTRUCTIONS = `instructions-${randomUUID()}`;
const TOOL = "mcp__counter__count";
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

const roots: string[] = [];
const servers: McpServerUnderTest[] = [];

afterAll(async () => {
  await Promise.all(servers.map((server) => server.close()));
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

/** Ends the child of the run whose working folder is `cwd`, with no chance to say anything. */
async function kill(cwd: string): Promise<void> {
  for (const pid of (await readdir("/proc")).map(Number).filter(Number.isInteger)) {
    const at = await readlink(`/proc/${pid}/cwd`).then(
      (path) => path,
      () => "",
    );
    if (at === cwd) process.kill(pid, "SIGKILL");
  }
}

async function folders() {
  const root = await mkdtemp(join(tmpdir(), "opencode-session-"));
  roots.push(root);
  const dirs = { cwd: join(root, "cwd"), home: join(root, "home"), configDir: join(root, "config"), tmpDir: join(root, "tmp") };
  for (const dir of Object.values(dirs)) await mkdir(dir);
  return dirs;
}

interface Setup {
  readonly store: FakeTranscriptStore;
  readonly scripts?: readonly (readonly unknown[])[];
  readonly start?: Partial<AgentStart>;
  readonly result?: (cwd: string) => string;
  /** The server never answers a call, so the run is stopped while the call waits. */
  readonly hold?: boolean;
  readonly blocks?: readonly unknown[];
}

async function begun(setup: Setup) {
  const dirs = await folders();
  const answered = () => ({ content: setup.blocks ?? [{ type: "text", text: setup.result?.(dirs.cwd) ?? "counted" }] });
  const server = await mcpServer({ result: answered, holdCalls: setup.hold === true });
  servers.push(server);
  const api = await recordingMessagesApi(setup.scripts ?? [messagesTextStream("done")]);
  const runtime = createRuntime({ drivers: { opencode: OPENCODE_DRIVER }, agentEngines: { opencode: openCodeSdkEngine({ installDir: OPENCODE_DIR ?? "" }) } });
  const agent = runtime.agent("opencode", {
    credential: { mode: "api-key", key: secret(KEY), baseUrl: api.baseUrl },
    dirs,
    tools: { builtins: "off", mcp: [{ name: "counter", url: server.url, bearer: secret(BEARER), allow: [] }], settings: "none" },
    env: { kind: "closed", set: { PATH: "/usr/bin:/bin" } },
    binary: { path: NODE_PROGRAM, runtime: "node" },
  });
  if (!agent.ok) throw new Error(agent.failure.message);
  const run = agent.value.start({ instructions: INSTRUCTIONS, prompt: "PROMPT-one", model: "stand-in-model", maxTurns: 4, store: setup.store, ...setup.start });
  const close = async (): Promise<void> => {
    await runtime.close();
    await api.close();
  };
  return { run, api, server, dirs, close };
}

async function ran(setup: Setup) {
  const { run, api, dirs, close } = await begun(setup);
  const events: AgentEvent[] = [];
  for await (const event of run.events) events.push(event);
  const result = await run.settled;
  await close();
  const session = events.findLast((event) => event.kind === "session");
  return { result, events, requests: api.requests, baseUrl: api.baseUrl, dirs, sessionId: session?.kind === "session" ? session.id : null, checkpoint: session?.kind === "session" ? session.checkpoint : null };
}

const textOf = (store: FakeTranscriptStore): string => [...store.entries.values()].flat().map((entry) => entry.json).join("\n");
const sent = (body: unknown): string => JSON.stringify((body as { messages: unknown }).messages);
const CALL = [messagesToolUseStream(TOOL, {}), messagesTextStream("counted it")];
const found = (text: string, values: readonly string[]): boolean[] => values.map((value) => text.includes(value));

describe.skipIf(!HAS_OPENCODE)("the session store with the real OpenCode library, which AGENT_TEST_OPENCODE_DIR names", () => {
  test("what is stored holds no key, bearer, instructions or folder, and a run elsewhere goes on from it", async () => {
    const store = fakeTranscriptStore();
    const first = await ran({ store, scripts: CALL, result: (cwd) => `read ${cwd}/notes with ${KEY} and ${BEARER}` });
    expect(first.result.ok).toBe(true);
    const text = textOf(store);
    expect(found(text, [KEY, BEARER, INSTRUCTIONS, ...Object.values(first.dirs), first.baseUrl])).toEqual([false, false, false, false, false, false, false, false]);
    expect(found(text, ["PROMPT-one", "counted it", "/notes"])).toEqual([true, true, true]);
    const reached = [...store.entries.values()].flat().find((entry) => entry.uuid === first.checkpoint);
    expect(JSON.parse(reached?.json ?? "{}")).toMatchObject({ type: "message", message: { type: "assistant" } });

    const second = await ran({ store, start: { prompt: "PROMPT-two", resume: { sessionId: first.sessionId as never } } });
    expect(second.result).toMatchObject({ ok: true, value: { sessionId: first.sessionId, turns: 1 } });
    const history = sent(second.requests[0]?.body);
    expect(found(history, ["PROMPT-one", "tool_result", `${second.dirs.cwd}/notes`, "counted it", "PROMPT-two"])).toEqual([true, true, true, true, true]);
    expect(history).not.toContain(first.dirs.cwd);

    const third = await ran({ store, start: { prompt: "PROMPT-three", resume: { sessionId: first.sessionId as never, checkpoint: first.checkpoint as string } } });
    expect(third.result.ok).toBe(true);
    expect(found(sent(third.requests[0]?.body), ["counted it", "PROMPT-two", "PROMPT-three"])).toEqual([true, false, true]);
  });

  const stops: readonly [string, (run: Awaited<ReturnType<typeof begun>>) => Promise<unknown>, string, boolean][] = [
    ["cancelled", ({ run }) => run.cancel(), "cancelled", true],
    ["whose child is killed", ({ dirs }) => kill(dirs.cwd), "exit", false],
  ];

  test.each(stops)("a run %s in the middle of a tool call leaves a store from which the next goes on", async (_name, stop, kind, callSeen) => {
    const store = fakeTranscriptStore();
    const first = await begun({ store, scripts: CALL, hold: true });
    const seen: AgentEvent[] = [];
    const reading = (async () => {
      for await (const event of first.run.events) {
        seen.push(event);
        if (event.kind === "tool") {
          await first.server.hears("tools/call");
          await stop(first);
        }
      }
    })();
    await reading;
    expect(await first.run.settled).toMatchObject({ ok: false, failure: { kind } });
    await first.close();
    const session = seen.find((event) => event.kind === "session");
    const next = await ran({ store, start: { prompt: "PROMPT-two", resume: { sessionId: (session?.kind === "session" ? session.id : "") as never } } });
    expect(next.result.ok).toBe(true);
    const history = sent(next.requests[0]?.body);
    expect(found(history, ["PROMPT-one", "PROMPT-two", "tool_use", "tool_result", "the call was stopped"])).toEqual([true, true, callSeen, callSeen, callSeen]);
  });

  test("after a structured answer and after the turn limit the session is still usable", async () => {
    const schema = { type: "object", properties: { total: { type: "integer" } }, required: ["total"], additionalProperties: false };
    const starts: readonly Partial<AgentStart>[] = [{ outputSchema: schema }, { maxTurns: 1 }];
    const scripts = [[messagesToolUseStream("StructuredOutput", { total: 3 })], CALL];
    for (const [at, start] of starts.entries()) {
      const store = fakeTranscriptStore();
      const first = await ran({ store, start, scripts: scripts[at] });
      const next = await ran({ store, start: { prompt: "PROMPT-two", resume: { sessionId: first.sessionId as never } } });
      expect(next.result.ok).toBe(true);
      const messages = (next.requests[0]?.body as { messages: { content: unknown }[] }).messages;
      const history = JSON.stringify(messages);
      expect(found(history, ["tool_use", "tool_result", '"text":""'])).toEqual([true, true, false]);
    }
  });

  test("an image a tool gave is stored and comes back", async () => {
    const store = fakeTranscriptStore();
    const first = await ran({ store, scripts: CALL, blocks: [{ type: "image", data: PIXEL, mimeType: "image/png" }] });
    expect(first.result.ok).toBe(true);
    const next = await ran({ store, start: { prompt: "PROMPT-two", resume: { sessionId: first.sessionId as never } } });
    expect(next.result.ok).toBe(true);
    const history = sent(next.requests[0]?.body);
    expect(found(history, [PIXEL, '"media_type":"image/png"', "PROMPT-two"])).toEqual([true, true, true]);
  });

  test("a compacted session is stored and goes on", async () => {
    const store = fakeTranscriptStore();
    const full = { input: 199_000, output: 5 };
    const scripts = [messagesToolUseStream(TOOL, {}, full), messagesTextStream("## Objective\nSUMMARY-TEXT"), messagesTextStream("done")];
    const first = await ran({ store, scripts });
    expect(first.result.ok).toBe(true);
    expect(first.events.map((event) => event.kind)).toContain("compacted");
    const next = await ran({ store, start: { prompt: "PROMPT-two", resume: { sessionId: first.sessionId as never } } });
    expect(next.result.ok).toBe(true);
    expect(found(sent(next.requests[0]?.body), ["SUMMARY-TEXT", "PROMPT-two"])).toEqual([true, true]);
  });

  test("a session taken up again is asked for its word of effort too", async () => {
    const store = fakeTranscriptStore();
    const first = await ran({ store, start: { model: "claude-sonnet-5-6", effort: "low" } });
    const next = await ran({ store, start: { model: "claude-sonnet-5-6", effort: { native: "max" }, resume: { sessionId: first.sessionId as never } } });
    expect([first.result.ok, next.result.ok]).toEqual([true, true]);
    expect([first, next].map((run) => (run.requests[0]?.body?.["output_config"] as { effort?: string } | undefined)?.effort)).toEqual(["low", "max"]);
  });
});
