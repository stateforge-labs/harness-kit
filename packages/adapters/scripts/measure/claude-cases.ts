// One case per cell and hook point of the Claude agent engine. A case passes only when its control shows that it could have failed.
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Kind, once, Pipeline, type Middleware } from "@stateforge-labs/harness-hooks";
import { isDeepStrictEqual } from "node:util";
import type { AgentStart } from "../../src/agent/types.ts";
import { fakeTranscriptStore, messagesTextStream, messagesToolUseStream } from "../../src/testing/index.ts";
import { COUNT_TOOL, countingMcpServer } from "../../test/agent/integration/counting-mcp-server.ts";
import { joinedPieces, liveScript, outcomesOf } from "../../test/agent/integration/live-text-script.ts";
import { numbered, recordingMessagesApi, type RecordedRequest } from "../../test/agent/integration/recording-messages-api.ts";
import { COUNT_ONCE, inWorld, KEY, makeWorld, optionsFor, runAgent, runUnguarded, type World } from "./claude-world.ts";

/** What a case saw: each entry is one thing that must hold, by name. */
export type Checks = Readonly<Record<string, boolean>>;
export type Case = () => Promise<Checks>;

const SERVER = "counter";
const TOOL = `mcp__${SERVER}__${COUNT_TOOL}`;
const CANARY = "canary-6b0e41";
const PROJECT_CANARY = "planted-project-91ac";
const USER_CANARY = "planted-user-57de";
const ANSWER = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false };
const DONE = messagesTextStream("done");
const callOf = (tool: string) => messagesToolUseStream(tool, {});
const UNKNOWN_CALL = callOf("no_such_tool");

const toolNames = (request: RecordedRequest): string[] => ((request.body["tools"] as { name: string }[] | undefined) ?? []).map((tool) => tool.name);
const carries = (request: RecordedRequest | undefined, text: string): boolean => request !== undefined && JSON.stringify(request.body).includes(text);
const endpoint = (url: string, allow: readonly string[] = []) => ({ builtins: "off" as const, mcp: [{ name: SERVER, url, bearer: null, allow }], settings: "none" as const });

/** One run against scripted answers: what the model was asked and what the run gave. */
async function scripted(world: World, scripts: readonly (readonly unknown[])[], start: Partial<AgentStart> = {}, over: Parameters<typeof optionsFor>[2] = {}) {
  const api = await recordingMessagesApi(scripts.map((script, at) => numbered(at + 1, script)));
  const run = await runAgent(optionsFor(world, api.baseUrl, over), { ...COUNT_ONCE, ...start });
  await api.close();
  return { ...run, requests: api.requests };
}

/** One run whose model calls the tool of a counting server once. */
async function counted(world: World, pipeline?: Pipeline, allow: readonly string[] = []) {
  const server = await countingMcpServer();
  const run = await scripted(world, [callOf(TOOL), DONE], pipeline === undefined ? {} : { hooks: { pipeline } }, { tools: endpoint(server.url, allow) });
  await server.close();
  return { ...run, calls: server.calls(), methods: server.methods };
}

const builtinToolsOff: Case = () =>
  inWorld(async (world) => {
    const run = await scripted(world, [DONE]);
    const control = await recordingMessagesApi([DONE]);
    await runUnguarded(world, control.baseUrl, { strictMcpConfig: true, settingSources: [] });
    await control.close();
    return { ran: run.result.ok, "no tool is offered": run.requests.every((request) => toolNames(request).length === 0), "control lists tools": control.requests.some((request) => toolNames(request).length > 0) };
  });

async function plantServer(world: World, url: string): Promise<void> {
  const entry = JSON.stringify({ mcpServers: { planted: { type: "http", url } } });
  for (const file of [join(world.dirs.configDir, ".claude.json"), join(world.dirs.cwd, ".mcp.json")]) await writeFile(file, entry);
}

const mcpNone: Case = () =>
  inWorld(async (world) => {
    const planted = await countingMcpServer();
    await plantServer(world, planted.url);
    const run = await scripted(world, [DONE]);
    const heardGuarded = planted.methods.length;
    const control = await recordingMessagesApi([DONE]);
    await runUnguarded(world, control.baseUrl, { strictMcpConfig: false, settingSources: ["user", "project"] });
    await control.close();
    await planted.close();
    return { ran: run.result.ok, "a configured server is not heard": heardGuarded === 0, "control hears it": planted.methods.length > 0 };
  });

const mcpAllowlist: Case = async () => {
  const outside = await inWorld((world) => counted(world, undefined, ["other"]));
  const inside = await inWorld((world) => counted(world, undefined, [COUNT_TOOL]));
  return { ran: outside.result.ok && inside.result.ok, "a tool off the list is not called": outside.calls === 0 && outside.methods.includes("tools/list"), "a listed tool is called": inside.calls === 1 };
};

async function environmentsWith(mark: string): Promise<readonly string[]> {
  const pids = (await readdir("/proc")).filter((name) => Number.isInteger(Number(name)) && Number(name) !== process.pid);
  const texts = await Promise.all(pids.map((pid) => readFile(join("/proc", pid, "environ"), "utf8").catch(() => "")));
  return texts.filter((text) => text.split("\0").includes(mark));
}

const closedEnvironment: Case = () =>
  inWorld(async (world) => {
    process.env["MEASURE_CANARY"] = CANARY;
    const mark = `MEASURE_MARK=${world.root}`;
    const seen: string[] = [];
    const api = await recordingMessagesApi([DONE], async () => void seen.push(...(await environmentsWith(mark))));
    const run = await runAgent(optionsFor(world, api.baseUrl, {}, { MEASURE_MARK: world.root }), COUNT_ONCE);
    await api.close();
    delete process.env["MEASURE_CANARY"];
    return { ran: run.result.ok, "the program was seen": seen.length > 0, "a variable of the parent is absent": seen.every((text) => !text.includes(CANARY)) };
  });

async function plantSettings(world: World, marker: string): Promise<void> {
  const settings = JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: `touch '${marker}'` }] }] } });
  await mkdir(join(world.dirs.cwd, ".claude"), { recursive: true });
  await writeFile(join(world.dirs.cwd, ".claude", "settings.json"), settings);
  await writeFile(join(world.dirs.configDir, "settings.json"), settings);
  await writeFile(join(world.dirs.cwd, "CLAUDE.md"), PROJECT_CANARY);
  await writeFile(join(world.dirs.configDir, "CLAUDE.md"), USER_CANARY);
}

const settingsSources: Case = () =>
  inWorld(async (world) => {
    const marker = join(world.root, "hook-ran");
    await plantSettings(world, marker);
    const run = await scripted(world, [DONE]);
    const ranGuarded = existsSync(marker);
    const sent = run.requests.some((request) => carries(request, PROJECT_CANARY) || carries(request, USER_CANARY));
    const control = await recordingMessagesApi([DONE]);
    await runUnguarded(world, control.baseUrl, { strictMcpConfig: true, settingSources: ["user", "project"] });
    await control.close();
    const found = control.requests.some((request) => carries(request, PROJECT_CANARY)) && control.requests.some((request) => carries(request, USER_CANARY));
    return { ran: run.result.ok, "no planted hook runs": !ranGuarded, "no planted memory is sent": !sent, "control runs the hook": existsSync(marker), "control sends the memory": found };
  });

const baseUrl: Case = () =>
  inWorld(async (world) => {
    const run = await scripted(world, [DONE]);
    return { ran: run.result.ok, "the request reaches the base url with the key": run.requests.length > 0 && run.requests.every((request) => request.key === KEY) };
  });

const resume: Case = () =>
  inWorld(async (world): Promise<Checks> => {
    const store = fakeTranscriptStore();
    const first = await scripted(world, [DONE], { prompt: `Remember ${CANARY}.`, store });
    const sessionId = first.output?.sessionId ?? null;
    if (sessionId === null) return { "the first run has a session": false };
    const elsewhere = await makeWorld(world.root);
    const second = await scripted(elsewhere, [DONE], { prompt: "Again.", store, resume: { sessionId } });
    return { ran: second.result.ok, "the earlier turn is sent from the store alone": carries(second.requests[0], CANARY), "the session id is kept": second.output?.sessionId === sessionId };
  });

const resumeCheckpoint: Case = () =>
  inWorld(async (world): Promise<Checks> => {
    const store = fakeTranscriptStore();
    const first = await scripted(world, [DONE], { prompt: `Remember ${PROJECT_CANARY}.`, store });
    const sessionId = first.output?.sessionId ?? null;
    const checkpoint = first.output?.checkpoint ?? null;
    if (sessionId === null || checkpoint === null) return { "the first run has a checkpoint": false };
    await scripted(world, [DONE], { prompt: `Remember ${USER_CANARY}.`, store, resume: { sessionId } });
    const third = await scripted(world, [DONE], { prompt: "Again.", store, resume: { sessionId, checkpoint } });
    return { ran: third.result.ok, "what came before the checkpoint is sent": carries(third.requests[0], PROJECT_CANARY), "what came after it is not": !carries(third.requests[0], USER_CANARY) };
  });

const perTurnUsage: Case = () =>
  inWorld(async (world) => {
    const run = await scripted(world, [messagesToolUseStream("no_such_tool", {}, { input: 11 }), messagesTextStream("done", { input: 22 })]);
    const inputs = run.events.flatMap((event) => (event.kind === "usage" ? [event.input] : []));
    return { ran: run.result.ok, "one usage event for each model message": isDeepStrictEqual(inputs, [11, 22]) };
  });

const structuredOutput: Case = () =>
  inWorld(async (world) => {
    const run = await scripted(world, [messagesToolUseStream("StructuredOutput", { answer: "yes" }), DONE], { outputSchema: ANSWER });
    return { ran: run.result.ok, "the answer is the output": isDeepStrictEqual(run.output?.output, { answer: "yes" }) };
  });

const unknownToolDetection: Case = () =>
  inWorld(async (world) => {
    const run = await scripted(world, [UNKNOWN_CALL, DONE]);
    const refused = run.events.filter((event) => event.kind === "refused" && event.source === "unknown-tool");
    return { ran: run.result.ok, "one refused event": refused.length === 1 };
  });

const sessionStore: Case = () =>
  inWorld(async (world) => {
    const store = fakeTranscriptStore();
    const mirrored = await scripted(world, [DONE], { store });
    const failing = fakeTranscriptStore();
    failing.failNext();
    const refused = await scripted(await makeWorld(world.root), [DONE], { store: failing });
    return { ran: mirrored.result.ok, "entries reach the store": [...store.entries.values()].some((entries) => entries.length > 0), "a failing store ends the run": refused.failure?.kind === "store-failed" };
  });

async function transcripts(world: World): Promise<number> {
  const names = await readdir(world.dirs.configDir, { recursive: true });
  return names.filter((name) => name.endsWith(".jsonl")).length;
}

const ephemeral: Case = () =>
  inWorld(async (world) => {
    const run = await scripted(world, [DONE]);
    const kept = await makeWorld(world.root);
    await scripted(kept, [DONE], { store: fakeTranscriptStore() });
    return { ran: run.result.ok, "no transcript file is left": (await transcripts(world)) === 0, "control leaves one": (await transcripts(kept)) > 0 };
  });

const maxBudget: Case = () =>
  inWorld(async (world) => {
    const costly = messagesToolUseStream("no_such_tool", {}, { input: 500_000, output: 1000 });
    const run = await scripted(world, [costly, DONE], { limits: { maxBudgetUsd: 0.001 } });
    return { "ends as budget-reached": run.failure?.kind === "budget-reached", "no further model call": run.requests.length === 1 };
  });

const preTool: Case = () =>
  inWorld(async (world) => {
    const denying: Middleware = (ctx, next) => (ctx.event.kind === Kind.PreTool ? { deny: { reason: CANARY } } : next());
    const run = await counted(world, new Pipeline().use(denying));
    return { ran: run.result.ok, "a denied call never reaches the server": run.calls === 0 && run.methods.includes("tools/list"), "the model sees the reason": carries(run.requests[1], CANARY) };
  });

/** A layer that counts the events of one kind. */
function counting(kind: string, seen: string[]): Middleware {
  return (ctx, next) => {
    if (ctx.event.kind === kind) seen.push(kind);
    return next();
  };
}

const postTool: Case = () =>
  inWorld(async (world) => {
    const seen: string[] = [];
    const run = await counted(world, new Pipeline().use(counting(Kind.PostTool, seen)));
    return { ran: run.result.ok, "the call was made": run.calls === 1, "the pipeline hears it once": seen.length === 1 };
  });

const promptSubmit: Case = () =>
  inWorld(async (world) => {
    const seen: string[] = [];
    const run = await scripted(world, [DONE], { hooks: { pipeline: new Pipeline().use(counting(Kind.PromptSubmit, seen)) } });
    return { ran: run.result.ok, "the pipeline hears the prompt once": seen.length === 1 };
  });

const stop: Case = () =>
  inWorld(async (world) => {
    let stops = 0;
    const onceMore: Middleware = (ctx, next) => {
      if (ctx.event.kind !== Kind.Stop) return next();
      stops += 1;
      return stops === 1 ? { continue: { reason: CANARY } } : {};
    };
    const run = await scripted(world, [DONE, DONE], { hooks: { pipeline: new Pipeline().use(onceMore) } });
    return { ran: run.result.ok, "a continue makes one more model call": run.requests.length === 2, "the model sees the reason": carries(run.requests[1], CANARY) };
  });

const sessionStart: Case = () =>
  inWorld(async (world) => {
    const context = once(() => CANARY, { kinds: [Kind.SessionStart, Kind.PromptSubmit] });
    const run = await scripted(world, [DONE], { hooks: { pipeline: new Pipeline().use(context) } });
    return { ran: run.result.ok, "the context of the session start reaches the first request": carries(run.requests[0], CANARY) };
  });

const textDelta: Case = () =>
  inWorld(async (world) => {
    const live = liveScript(KEY);
    const api = await recordingMessagesApi([live.script]);
    const run = await runAgent(optionsFor(world, api.baseUrl), COUNT_ONCE, live.saw);
    await api.close();
    const whole = run.events.findIndex((event) => event.kind === "text" && event.text === live.text);
    const first = run.events.findIndex((event) => event.kind === "text-delta");
    return { ran: run.result.ok, "a piece comes while the model still writes": first >= 0 && first < whole, "the pieces joined are the text": joinedPieces(run.events) === live.text, "a secret split over two pieces is cut": !JSON.stringify(run.events).includes(KEY) };
  });

const toolEnd: Case = async () => {
  const good = await inWorld((world) => counted(world));
  const bad = await inWorld((world) => scripted(world, [UNKNOWN_CALL, DONE]));
  return { ran: good.result.ok && bad.result.ok, "a call that ran ends as done": isDeepStrictEqual(outcomesOf(good.events), ["done"]) && good.calls === 1, "a call that could not run does not (control)": isDeepStrictEqual(outcomesOf(bad.events), ["refused"]) };
};

export const CLAUDE_CASES: Readonly<Record<string, Case>> = {
  "builtin-tools-off": builtinToolsOff,
  "mcp-none": mcpNone,
  "mcp-allowlist": mcpAllowlist,
  "closed-env": closedEnvironment,
  "settings-sources": settingsSources,
  "base-url": baseUrl,
  resume,
  "resume-checkpoint": resumeCheckpoint,
  "per-turn-usage": perTurnUsage,
  "structured-output": structuredOutput,
  "unknown-tool-detection": unknownToolDetection,
  "session-store": sessionStore,
  ephemeral,
  "max-budget": maxBudget,
  "text-delta": textDelta,
  "tool-end": toolEnd,
  "pre-tool": preTool,
  "post-tool": postTool,
  "prompt-submit": promptSubmit,
  stop,
  "session-start": sessionStart,
};
