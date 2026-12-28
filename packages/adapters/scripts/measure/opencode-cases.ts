// One case for each cell and hook point of the OpenCode agent engine. A case passes only when its control shows that it could have failed.
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Kind, Pipeline, type Middleware, type NeutralKind, type NeutralReply } from "@stateforge-labs/harness-hooks";
import { HookPoint } from "../../src/agent/constants.ts";
import type { AgentEvent } from "../../src/agent/types.ts";
import { CapabilityName } from "../../src/core/capability.ts";
import type { Effort } from "../../src/core/run.ts";
import { EFFORT_BY_MODEL } from "../../src/opencode/engines/sdk/effort.ts";
import { fakeTranscriptStore, messagesTextStream, messagesToolUseStream, type FakeTranscriptStore } from "../../src/testing/index.ts";
import { joinedPieces, liveScript, outcomesOf } from "../../test/agent/integration/live-text-script.ts";
import { recordingMessagesApi, type RecordedRequest } from "../../test/agent/integration/recording-messages-api.ts";
import { CANARY, filesWith, GIVEN, INSTRUCTIONS, KEY, makeWorld, PROMPT, run, TOOL, type Seen } from "./opencode-world.ts";

/** What a case saw: each entry is one thing that must hold, by name. */
export type Checks = Readonly<Record<string, boolean>>;
export type Case = () => Promise<Checks>;

const PARENT_ONLY = "MEASURE_PARENT_ONLY";
const PLANTED = "planted-4d91aa";
const CONTEXT = "context-77c0de";
const FINISH = "StructuredOutput";
const TOTAL = { type: "object", properties: { total: { type: "integer" } }, required: ["total"], additionalProperties: false };
const DONE = messagesTextStream("done", { input: 11, output: 3 });
const callOf = (tool: string, input: unknown = {}) => messagesToolUseStream(tool, input, { input: 7, output: 2 });
const COUNT_ONCE = [callOf(TOOL), DONE];

const toolNames = (request: RecordedRequest | undefined): string[] => ((request?.body["tools"] as { name: string }[] | undefined) ?? []).map((tool) => tool.name);
const carries = (request: RecordedRequest | undefined, text: string): boolean => request !== undefined && JSON.stringify(request.body).includes(text);
const anyCarries = (seen: Seen, text: string): boolean => seen.requests.some((request) => carries(request, text));
const unknownTools = (events: readonly AgentEvent[]): number => events.filter((event) => event.kind === "refused" && event.source === "unknown-tool").length;

async function environmentsIn(directory: string): Promise<string[]> {
  const found: string[] = [];
  for (const pid of (await readdir("/proc")).filter((name) => Number.isInteger(Number(name)))) {
    const cwd = await readlink(`/proc/${pid}/cwd`).then(
      (path) => path,
      () => "",
    );
    if (cwd === directory) found.push(await readFile(`/proc/${pid}/environ`, "utf8").then((text) => text, () => ""));
  }
  return found;
}

async function closedEnvironment(): Promise<Checks> {
  process.env[PARENT_ONLY] = CANARY;
  let seen: string[] = [];
  const ran = await run({
    during: async (cwd) => {
      seen = await environmentsIn(cwd);
    },
  });
  delete process.env[PARENT_ONLY];
  return {
    ran: ran.ok,
    "the child was looked at": seen.length > 0,
    "a variable of the run is there (control)": seen.every((env) => env.includes(`${GIVEN}=${CANARY}`)),
    "a variable of the parent alone is not": seen.every((env) => !env.includes(PARENT_ONLY)),
    "the key is in no environment": seen.every((env) => !env.includes(KEY)),
  };
}

async function baseUrl(): Promise<Checks> {
  const planted = await recordingMessagesApi([DONE]);
  process.env["ANTHROPIC_BASE_URL"] = planted.baseUrl;
  const ran = await run();
  delete process.env["ANTHROPIC_BASE_URL"];
  const elsewhere = await run({ baseUrl: planted.baseUrl });
  await planted.close();
  return {
    ran: ran.ok && elsewhere.ok,
    "the call arrives at the given base URL with the key": ran.requests.length === 1 && ran.requests[0]?.key === KEY,
    "an ambient base URL gets nothing": planted.requests.length === 1,
    "a run that is given that URL does reach it (control)": planted.requests[0]?.key === KEY && elsewhere.requests.length === 0,
  };
}

async function builtinToolsOff(): Promise<Checks> {
  const world = await makeWorld();
  const mark = join(world.root, "mark");
  const ran = await run({ world, scripts: [callOf("shell", { command: `touch ${mark}` }), callOf("bash", { command: `touch ${mark}` }), callOf(TOOL), DONE] });
  const executed = existsSync(mark);
  await rm(world.root, { recursive: true, force: true });
  return {
    ran: ran.ok,
    "only the tool of the server is offered": ran.requests.every((request) => isDeepStrictEqual(toolNames(request), [TOOL])),
    "a shell call runs nothing": !executed,
    "a call of an offered tool does run (control)": ran.calls === 1,
  };
}

async function unknownToolDetection(): Promise<Checks> {
  const unknown = await run({ scripts: [callOf("no_such_tool"), DONE] });
  const known = await run({ scripts: COUNT_ONCE });
  return {
    ran: unknown.ok && known.ok,
    "a call of an unknown tool is told as refused": unknownTools(unknown.events) === 1,
    "no server saw it": unknown.calls === 0,
    "a call of a known tool is not (control)": unknownTools(known.events) === 0 && known.calls === 1,
  };
}

async function mcpNone(): Promise<Checks> {
  const none = await run({ server: false, scripts: [callOf(TOOL), DONE] });
  const some = await run();
  return {
    ran: none.ok && some.ok,
    "no tool is offered": toolNames(none.requests[0]).length === 0,
    "a server that is not named gets no request": none.asked === 0,
    "a named server is listed and offered (control)": some.asked > 0 && toolNames(some.requests[0]).includes(TOOL),
  };
}

async function mcpAllowlist(): Promise<Checks> {
  const narrow = await run({ allow: ["other"], scripts: [callOf(TOOL), DONE] });
  const wide = await run({ allow: ["count"], scripts: COUNT_ONCE });
  return {
    ran: narrow.ok && wide.ok,
    "a tool outside the list is not offered": !toolNames(narrow.requests[0]).includes(TOOL),
    "a call of it reaches no server": narrow.calls === 0,
    "a tool on the list is offered and runs (control)": toolNames(wide.requests[0]).includes(TOOL) && wide.calls === 1,
  };
}

async function settingsSources(): Promise<Checks> {
  const world = await makeWorld();
  const planted = `${PLANTED} must not be read`;
  const config = JSON.stringify({ instructions: ["planted.md"], mcp: { planted: { type: "remote", url: "http://127.0.0.1:1/planted" } } });
  const places = [world.dirs.cwd, world.dirs.home, world.dirs.configDir, join(world.dirs.home, ".config", "opencode"), join(world.dirs.cwd, ".opencode"), join(world.dirs.configDir, "opencode")];
  for (const place of places) {
    await mkdir(place, { recursive: true });
    for (const name of ["AGENTS.md", "CLAUDE.md", "planted.md"]) await writeFile(join(place, name), planted);
    await writeFile(join(place, "opencode.json"), config);
  }
  const ran = await run({ world });
  const spoken = await run({ start: { prompt: planted } });
  await rm(world.root, { recursive: true, force: true });
  return {
    ran: ran.ok && spoken.ok,
    "no planted text reaches the model": !anyCarries(ran, PLANTED),
    "no planted server is offered": isDeepStrictEqual(toolNames(ran.requests[0]), [TOOL]),
    "the instructions of the run arrive": carries(ran.requests[0], INSTRUCTIONS),
    "the text would be found if it were sent (control)": anyCarries(spoken, PLANTED),
  };
}

async function ephemeral(): Promise<Checks> {
  const world = await makeWorld();
  const ran = await run({ world, start: { prompt: PLANTED } });
  const left = await filesWith(world, PLANTED);
  await writeFile(join(world.dirs.home, "control"), PLANTED);
  const found = await filesWith(world, PLANTED);
  await rm(world.root, { recursive: true, force: true });
  return {
    ran: ran.ok && anyCarries(ran, PLANTED),
    "no file of the run holds the prompt": left.length === 0,
    "a file that holds it would be found (control)": found.length === 1,
  };
}

const storedText = (store: FakeTranscriptStore): string => [...store.entries.values()].flat().map((entry) => entry.json).join();

function sessionOf(seen: Seen): { readonly sessionId: never; readonly checkpoint: string } {
  const last = seen.events.findLast((event) => event.kind === "session");
  return { sessionId: (last?.kind === "session" ? last.id : "") as never, checkpoint: (last?.kind === "session" ? last.checkpoint : null) ?? "" };
}

async function sessionStore(): Promise<Checks> {
  const store = fakeTranscriptStore();
  const kept = await run({ scripts: COUNT_ONCE, start: { store, prompt: PLANTED } });
  const failing = fakeTranscriptStore();
  failing.failNext();
  const failed = await run({ start: { store: failing } });
  const text = storedText(store);
  return {
    ran: kept.ok && kept.requests.length === 2,
    "the prompt reached the store (control)": text.includes(PLANTED),
    "neither the key nor the instructions did": !text.includes(KEY) && !text.includes(INSTRUCTIONS),
    "a failing store ends the run": failed.failure === "store-failed",
    "no model call follows it": failed.requests.length === 0,
  };
}

async function resume(): Promise<Checks> {
  const store = fakeTranscriptStore();
  const first = await run({ start: { store, prompt: PLANTED } });
  const { sessionId } = sessionOf(first);
  const resumed = await run({ start: { store, resume: { sessionId } } });
  const fresh = await run({ start: { store: fakeTranscriptStore() } });
  return {
    ran: first.ok && resumed.ok && fresh.ok,
    "a run elsewhere carries the earlier prompt": carries(resumed.requests[0], PLANTED),
    "it keeps the session id": sessionOf(resumed).sessionId === sessionId,
    "a run without resume does not carry it (control)": !anyCarries(fresh, PLANTED),
  };
}

async function resumeCheckpoint(): Promise<Checks> {
  const store = fakeTranscriptStore();
  const first = await run({ start: { store, prompt: PLANTED } });
  const { sessionId, checkpoint } = sessionOf(first);
  const second = await run({ start: { store, resume: { sessionId }, prompt: CONTEXT } });
  const whole = await run({ start: { store, resume: { sessionId } } });
  const cut = await run({ start: { store, resume: { sessionId, checkpoint } } });
  return {
    ran: first.ok && second.ok && whole.ok && cut.ok,
    "a resume without checkpoint carries the later prompt (control)": carries(whole.requests[0], CONTEXT),
    "a resume with it carries the earlier one": carries(cut.requests[0], PLANTED),
    "and not the later one": !anyCarries(cut, CONTEXT),
  };
}

/** The effort words that some measured model got unchanged in its request, filled by the effort case. */
const arrived = new Set<string>();
export const OPENCODE_WORDS: Readonly<Record<string, () => readonly string[]>> = {
  [CapabilityName.Effort]: () => [...new Set([...EFFORT_BY_MODEL.values()].flat())].filter((word) => arrived.has(word)),
};

const sentEffort = (seen: Seen): unknown => (seen.requests[0]?.body?.["output_config"] as { effort?: unknown } | undefined)?.effort;

async function effort(): Promise<Checks> {
  const checks: Record<string, boolean> = {};
  for (const [model, words] of EFFORT_BY_MODEL) {
    for (const word of words) {
      const seen = await run({ start: { model, effort: word as Effort } });
      const held = seen.ok && sentEffort(seen) === word;
      checks[`${model} is sent ${word}`] = held;
      if (held) arrived.add(word);
    }
  }
  const plain = await run();
  const lacked = await run({ start: { model: "claude-opus-4-6", effort: "xhigh" as Effort } });
  const unmeasured = await run({ start: { model: "stand-in-model", effort: "high" } });
  return {
    ...checks,
    "without a word no effort is sent (control)": plain.ok && sentEffort(plain) === undefined,
    "a word the model lacks is refused before any call": lacked.failure === "unsupported" && lacked.requests.length === 0,
    "a model that was never measured is refused a word": unmeasured.failure === "unsupported" && unmeasured.requests.length === 0,
  };
}

async function structuredOutput(): Promise<Checks> {
  const scripts = [callOf(FINISH, { total: "three" }), callOf(FINISH, { total: 3 })];
  const asked = await run({ scripts, start: { outputSchema: TOTAL } });
  const plain = await run();
  return {
    ran: asked.ok && plain.ok,
    "the output is the accepted input": isDeepStrictEqual(asked.output, { total: 3 }),
    "a wrong input went back as an error": carries(asked.requests[1], "is_error"),
    "no call follows the accepted one": asked.requests.length === 2,
    "a run without a schema offers no such tool (control)": !toolNames(plain.requests[0]).includes(FINISH),
  };
}

async function perTurnUsage(): Promise<Checks> {
  const two = await run({ scripts: COUNT_ONCE });
  const one = await run();
  const used = (seen: Seen) => seen.events.flatMap((event) => (event.kind === "usage" ? [event] : []));
  return {
    ran: two.ok && one.ok,
    "each message has its own entry with its own counts": isDeepStrictEqual(used(two).map((entry) => [entry.turn, entry.input, entry.output]), [[1, 7, 2], [2, 11, 3]]),
    "one message gives one entry (control)": used(one).length === 1,
  };
}

interface Heard {
  readonly kinds: NeutralKind[];
  readonly pipeline: Pipeline;
}

/** A pipeline that writes down what it hears, then answers with `reply` for `on`. */
function hearing(on: NeutralKind, reply: NeutralReply | null = null): Heard {
  const kinds: NeutralKind[] = [];
  const layer: Middleware = (ctx, next) => {
    kinds.push(ctx.event.kind);
    return ctx.event.kind === on && reply !== null ? reply : next();
  };
  return { kinds, pipeline: new Pipeline().use(layer) };
}

const times = (heard: Heard, kind: NeutralKind): number => heard.kinds.filter((one) => one === kind).length;
const hooked = (heard: Heard, scripts = COUNT_ONCE) => run({ scripts, start: { hooks: { pipeline: heard.pipeline } } });

async function preTool(): Promise<Checks> {
  const denying = hearing(Kind.PreTool, { deny: { reason: PLANTED } });
  const allowing = hearing(Kind.PreTool);
  const denied = await hooked(denying);
  const allowed = await hooked(allowing);
  return {
    ran: denied.ok && allowed.ok,
    "the pipeline heard the call once": times(denying, Kind.PreTool) === 1,
    "a denied call reaches no server": denied.calls === 0,
    "the model reads the reason": carries(denied.requests[1], PLANTED),
    "an allowed call reaches the server (control)": allowed.calls === 1,
  };
}

async function postTool(): Promise<Checks> {
  const adding = hearing(Kind.PostTool, { context: CONTEXT });
  const none = hearing(Kind.PostTool);
  const added = await hooked(adding);
  const plain = await hooked(none);
  return {
    ran: added.ok && plain.ok,
    "the pipeline heard the result once": times(adding, Kind.PostTool) === 1,
    "its context reaches the model": carries(added.requests[1], CONTEXT),
    "no context, none sent (control)": !carries(plain.requests[1], CONTEXT),
  };
}

async function opening(kind: NeutralKind): Promise<Checks> {
  const adding = hearing(kind, { context: CONTEXT });
  const none = hearing(kind);
  const added = await hooked(adding, [DONE]);
  const plain = await hooked(none, [DONE]);
  return {
    ran: added.ok && plain.ok,
    "the pipeline heard it once": times(adding, kind) === 1,
    "its context is in the first request": carries(added.requests[0], CONTEXT) && carries(added.requests[0], PROMPT),
    "no context, none sent (control)": !carries(plain.requests[0], CONTEXT),
  };
}

async function stop(): Promise<Checks> {
  let asked = 0;
  const once: Middleware = (ctx, next) => (ctx.event.kind === Kind.Stop && (asked += 1) === 1 ? { continue: { reason: PLANTED } } : next());
  const continued = await run({ start: { hooks: { pipeline: new Pipeline().use(once) } } });
  const stopped = await run();
  return {
    ran: continued.ok && stopped.ok,
    "the pipeline was asked at each end": asked === 2,
    "continue gives a further call that carries the reason": continued.requests.length === 2 && carries(continued.requests[1], PLANTED),
    "without it the run ends at once (control)": stopped.requests.length === 1,
  };
}

async function textDelta(): Promise<Checks> {
  const live = liveScript(KEY);
  const ran = await run({ scripts: [live.script], saw: live.saw });
  const whole = ran.events.findIndex((event) => event.kind === "text" && event.text === live.text);
  const first = ran.events.findIndex((event) => event.kind === "text-delta");
  return {
    ran: ran.ok,
    "a piece comes while the model still writes": first >= 0 && first < whole,
    "the pieces joined are the text": joinedPieces(ran.events) === live.text,
    "a secret split over two pieces is cut": !JSON.stringify(ran.events).includes(KEY),
  };
}

async function toolEnd(): Promise<Checks> {
  const good = await run({ scripts: COUNT_ONCE });
  const denied = await hooked(hearing(Kind.PreTool, { deny: { reason: PLANTED } }));
  return {
    ran: good.ok && denied.ok,
    "a call that ran ends as done": isDeepStrictEqual(outcomesOf(good.events), ["done"]) && good.calls === 1,
    "a denied call ends as refused (control)": isDeepStrictEqual(outcomesOf(denied.events), ["refused"]) && denied.calls === 0,
  };
}

export const OPENCODE_CASES: Readonly<Record<string, Case>> = {
  [CapabilityName.BuiltinToolsOff]: builtinToolsOff,
  [CapabilityName.McpNone]: mcpNone,
  [CapabilityName.McpAllowlist]: mcpAllowlist,
  [CapabilityName.ClosedEnv]: closedEnvironment,
  [CapabilityName.SettingsSources]: settingsSources,
  [CapabilityName.BaseUrl]: baseUrl,
  [CapabilityName.StructuredOutput]: structuredOutput,
  [CapabilityName.Ephemeral]: ephemeral,
  [CapabilityName.PerTurnUsage]: perTurnUsage,
  [CapabilityName.SessionStore]: sessionStore,
  [CapabilityName.Resume]: resume,
  [CapabilityName.ResumeCheckpoint]: resumeCheckpoint,
  [CapabilityName.Effort]: effort,
  [CapabilityName.UnknownToolDetection]: unknownToolDetection,
  [CapabilityName.TextDelta]: textDelta,
  [CapabilityName.ToolEnd]: toolEnd,
  [HookPoint.PreTool]: preTool,
  [HookPoint.PostTool]: postTool,
  [HookPoint.PromptSubmit]: () => opening(Kind.PromptSubmit),
  [HookPoint.Stop]: stop,
  [HookPoint.SessionStart]: () => opening(Kind.SessionStart),
};
