// The stored session of a run: what is written, what is read back, and every way the store can spoil a run.
import { describe, expect, test } from "bun:test";
import type { AgentEvent, AgentStart, StoreEntry, StoreKey, TranscriptStore } from "../../../src/agent/types.ts";
import { openCodeSdkEngine } from "../../../src/opencode/engines/sdk/engine.ts";
import type { ChildMessage, ParentMessage } from "../../../src/opencode/engines/sdk/protocol.ts";
import { piecesOf } from "../../../src/opencode/engines/sdk/pieces.ts";
import { placesOf } from "../../../src/opencode/engines/sdk/places.ts";
import { fakeClock } from "../../../src/testing/fake-clock.ts";
import { fakeChild, type FakeChild } from "./fake-child.ts";
import { collected, countingTools, KEY, runInput, TOOL } from "./run-input.ts";

const SESSION = "ses_1";
const SIGNED = { signature: "sig" };

const user = (id: string, text: string) => ({ id, type: "user", time: { created: 1 }, text });
const answer = (id: string, ...content: readonly unknown[]) => ({
  id,
  type: "assistant",
  time: { created: 2, completed: 3 },
  agent: "build",
  model: { id: "m1", providerID: "account" },
  content,
});
const words = (text: string) => ({ type: "text", text });
const call = (status: string, more: Readonly<Record<string, unknown>> = {}) => ({
  type: "tool",
  id: "toolu_1",
  name: TOOL,
  state: { status, input: { path: "/work/a.txt" }, content: [words(`read /work/a.txt with ${KEY}`)], ...more },
  time: { created: 2 },
});

const records = (message: unknown): ChildMessage[] => piecesOf(JSON.stringify(message), 40).map((piece) => ({ type: "record", ...piece }));

/** One save of the child: the records of what is new, then the order of all. */
const save = (all: readonly { readonly id: string }[], fresh: readonly unknown[] = all): ChildMessage[] => [...fresh.flatMap(records), { type: "saved", order: all.map((one) => one.id) }];

/** A child that keeps `first` before its first model request and `last` before the end. */
function keeping(first: readonly ChildMessage[], last: readonly ChildMessage[] = []): FakeChild {
  return fakeChild((message: ParentMessage, child) => {
    if (message.type === "init") child.say({ type: "ready", tools: [TOOL], session: SESSION });
    if (message.type === "prompt") [...first, { type: "request", ask: 1, retry: false } as const].forEach(child.say);
    if (message.type === "go") [...last, { type: "ended" } as const].forEach(child.say);
    if (message.type === "close") child.exit(0);
  });
}

interface Memory extends TranscriptStore {
  readonly entries: StoreEntry[];
  readonly keys: StoreKey[];
}

function memory(entries: readonly StoreEntry[] = []): Memory {
  const held: StoreEntry[] = [...entries];
  const keys: StoreKey[] = [];
  return {
    entries: held,
    keys,
    append: async (key, added) => {
      keys.push(key);
      held.push(...added);
    },
    load: async () => (held.length === 0 ? null : held),
    listSubkeys: async () => [],
  };
}

const stored = (message: { readonly id: string }): StoreEntry => ({ uuid: message.id, json: JSON.stringify(message) });
const head = (order: readonly string[], format = 1): StoreEntry => ({ uuid: SESSION, json: JSON.stringify({ format, session: SESSION, order }) });

async function ran(child: FakeChild, start: Partial<AgentStart>) {
  let launched = 0;
  const launch: typeof child.launch = (request, clock) => {
    launched += 1;
    return child.launch(request, clock);
  };
  const run = openCodeSdkEngine({ launch, tools: countingTools().open }).start(runInput({ start }));
  const events = collected(run.events);
  const result = await run.done;
  return { result, events: await events, launched };
}

const resume = (more: Readonly<Record<string, unknown>> = {}) => ({ sessionId: SESSION as never, ...more });
const parsed = (entry: StoreEntry | undefined): unknown => JSON.parse(entry?.json ?? "null");
const sessions = (events: readonly AgentEvent[]) => events.filter((event) => event.kind === "session");

describe("what a run writes to the store", () => {
  test("one entry for each message and one for the head, without the folders of the run or the key", async () => {
    const all = [user("msg_1", `go in /work, not /workshop, with ${KEY}`), answer("msg_2", { type: "reasoning", text: "hm", native: SIGNED }, call("completed"), words(""))];
    const store = memory();
    const { result, events } = await ran(keeping(save(all.slice(0, 1)), save(all, all.slice(1))), { store });
    expect(result.ok).toBe(true);
    expect(store.entries.map((entry) => entry.uuid)).toEqual(["msg_1", SESSION, "msg_2", SESSION]);
    expect(parsed(store.entries.at(-1))).toEqual({ format: 1, session: SESSION, order: ["msg_1", "msg_2"] });
    expect(store.keys[0]).toEqual({ projectKey: "opencode", sessionId: SESSION });
    const text = store.entries.map((entry) => entry.json).join("\n");
    expect([text.includes(KEY), text.includes("/work/"), text.includes("/workshop"), text.includes("be brief")]).toEqual([false, false, true, false]);
    expect((parsed(store.entries[2]) as { content: unknown[] }).content).toHaveLength(2);
    expect(sessions(events)).toEqual([
      { kind: "session", id: SESSION as never, checkpoint: null },
      { kind: "session", id: SESSION as never, checkpoint: "msg_2" },
    ]);
  });

  test("what is not finished is left out, and a provider's answer to a failed call too", async () => {
    const running = answer("msg_2", call("running"));
    const refused = { ...answer("msg_3", words("no")), error: { type: "provider.auth", message: "no", status: 401, response: { body: "private" } } };
    const unfinished = { ...answer("msg_4", words("half")), time: { created: 2 } };
    const all = [user("msg_1", "go"), running, refused, unfinished, { id: "msg_5", type: "idle", time: { created: 4 }, outcome: "failed" }];
    const store = memory();
    await ran(keeping(save(all)), { store });
    expect(parsed(store.entries.at(-1))).toMatchObject({ order: ["msg_1", "msg_3"] });
    expect(store.entries.map((entry) => entry.json).join()).not.toContain("private");
  });

  test("a message of an unknown shape ends the run as store-failed", async () => {
    const odd = { ...user("msg_1", "go"), files: [{ uri: "file:///etc/passwd" }] };
    const { result } = await ran(keeping(save([odd])), { store: memory() });
    expect(result).toMatchObject({ ok: false, failure: { kind: "store-failed" } });
  });

  test.each([1, 2])("a store that rejects write %i ends the run, and no model call is asked for after it", async (failing) => {
    let writes = 0;
    const store: TranscriptStore = {
      ...memory(),
      append: async () => {
        if ((writes += 1) === failing) throw new Error(`disk full ${KEY}`);
      },
    };
    const all = [user("msg_1", "go"), answer("msg_2", words("done"))];
    const child = keeping(save(all.slice(0, 1)), save(all, all.slice(1)));
    const { result } = await ran(child, { store });
    expect(result).toMatchObject({ ok: false, failure: { kind: "store-failed", reason: expect.stringContaining("disk full [redacted]") } });
    expect(child.heard.filter((message) => message.type === "go")).toHaveLength(failing - 1);
  });

  test("a cancel leaves the child its chance to keep the session before it is ended", async () => {
    let signal: AbortSignal | undefined;
    let endedEarly: boolean | undefined;
    let waits: () => void = () => {};
    const working = new Promise<void>((resolve) => (waits = resolve));
    const child = fakeChild((message, fake) => {
      if (message.type === "init") fake.say({ type: "ready", tools: [TOOL], session: SESSION });
      if (message.type === "prompt") waits();
      if (message.type === "interrupt") {
        endedEarly = signal?.aborted;
        [...save([user("msg_1", "go")]), { type: "failed", reason: "interrupted", message: "", error: null } as const].forEach(fake.say);
      }
      if (message.type === "close") fake.exit(0);
    });
    const launch: typeof child.launch = (request, clock) => ((signal = request.signal), child.launch(request, clock));
    const store = memory();
    const run = openCodeSdkEngine({ launch, tools: countingTools().open }).start(runInput({ start: { store } }));
    const events = collected(run.events);
    await working;
    run.cancel();
    expect(await run.done).toMatchObject({ ok: false, failure: { kind: "cancelled" } });
    await events;
    expect(endedEarly).toBe(false);
    expect(store.entries.map((entry) => entry.uuid)).toEqual(["msg_1", SESSION]);
  });

  test("a cancelled run settles although the store never answers", async () => {
    const clock = fakeClock();
    let called: () => void = () => {};
    const writing = new Promise<void>((resolve) => (called = resolve));
    const store: TranscriptStore = { ...memory(), append: () => (called(), new Promise(() => {})) };
    const child = keeping(save([user("msg_1", "go")]));
    const run = openCodeSdkEngine({ launch: child.launch, tools: countingTools().open }).start(runInput({ start: { store }, clock }));
    const events = collected(run.events);
    await writing;
    run.cancel();
    let settled = false;
    const done = run.done.finally(() => (settled = true));
    while (!settled) {
      clock.advance(1_000);
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(await done).toMatchObject({ ok: false, failure: { kind: "cancelled" } });
    await events;
  });
});

const EARLIER = [user("msg_1", "one in \uE000cwd\uE001"), answer("msg_2", words("first")), user("msg_3", "two"), answer("msg_4", words("second"))];
const IDS = EARLIER.map((message) => message.id);
const EARLIER_ENTRIES = [...EARLIER.map(stored), head(IDS)];

const restoredOf = (child: FakeChild): { id: string; text?: string }[] => {
  let held = "";
  return child.heard.flatMap((message) => {
    if (message.type !== "restore") return [];
    held += message.piece;
    if (message.more) return [];
    const whole = JSON.parse(held) as { id: string };
    held = "";
    return [whole];
  });
};

describe("taking a stored session up again", () => {
  test("the messages go to the child before it starts, with the folders of this run, and the id stays", async () => {
    const child = keeping([]);
    const { result, events } = await ran(child, { store: memory(EARLIER_ENTRIES), resume: resume() });
    expect(result.ok).toBe(true);
    expect(child.heard.map((message) => message.type).slice(0, 5)).toEqual(["restore", "restore", "restore", "restore", "init"]);
    expect(restoredOf(child).map((message) => message.id)).toEqual(IDS);
    expect(restoredOf(child)[0]?.text).toBe("one in /work");
    expect(child.heard[4]).toMatchObject({ keep: true, restore: { id: SESSION, location: { directory: "/work" } } });
    expect(sessions(events)).toEqual([{ kind: "session", id: SESSION as never, checkpoint: "msg_4" }]);
  });

  test("a checkpoint drops what came after it, and the next save says so", async () => {
    const store = memory(EARLIER_ENTRIES);
    const next = user("msg_5", "again");
    const child = keeping(save([...EARLIER.slice(0, 2), next], [next]));
    const { result } = await ran(child, { store, resume: resume({ checkpoint: "msg_2" }) });
    expect(result.ok).toBe(true);
    expect(restoredOf(child).map((message) => message.id)).toEqual(["msg_1", "msg_2"]);
    expect(parsed(store.entries.at(-1))).toMatchObject({ order: ["msg_1", "msg_2", "msg_5"] });
    const after = keeping([]);
    await ran(after, { store, resume: resume() });
    expect(restoredOf(after).map((message) => message.id)).toEqual(["msg_1", "msg_2", "msg_5"]);
  });

  test("a later entry of the same id replaces the earlier one", async () => {
    const child = keeping([]);
    await ran(child, { store: memory([...EARLIER_ENTRIES, stored(user("msg_3", "two, as said last"))]), resume: resume() });
    expect(restoredOf(child)[2]?.text).toBe("two, as said last");
  });

  test.each([
    ["no store", {}],
    ["an empty store", { store: memory() }],
  ])("with %s the session is not found, and no child starts", async (_name, start) => {
    const { result, launched } = await ran(keeping([]), { ...start, resume: resume() });
    expect(result).toMatchObject({ ok: false, failure: { kind: "session-not-found", sessionId: SESSION } });
    expect(launched).toBe(0);
  });

  test("a checkpoint that names no stored message is refused", async () => {
    const { result, launched } = await ran(keeping([]), { store: memory(EARLIER_ENTRIES), resume: resume({ checkpoint: "msg_9" }) });
    expect(result).toMatchObject({ ok: false, failure: { kind: "invalid-config", field: "resume.checkpoint" } });
    expect(launched).toBe(0);
  });

  const fileCall = (uri: string) => answer("msg_2", { ...call("completed"), state: { status: "completed", input: {}, content: [{ type: "file", uri, mime: "image/png" }] } });
  const spoiled: Readonly<Record<string, readonly StoreEntry[]>> = {
    "is not JSON": [{ uuid: "msg_1", json: "{" }, head([])],
    "is of a foreign kind": [{ uuid: "x", json: '{"type":"user","uuid":"x"}' }, head([])],
    "has another field": [stored({ ...user("msg_1", "go"), extra: 1 } as never), head(["msg_1"])],
    "has another id than its entry": [{ uuid: "msg_2", json: JSON.stringify(user("msg_1", "go")) }, head(["msg_2"])],
    "holds a call without a result": [stored(answer("msg_1", call("running"))), head(["msg_1"])],
    "names a file outside the message": [stored(fileCall("file:///etc/passwd")), head(["msg_2"])],
    "has no head": [stored(user("msg_1", "go"))],
    "has a head that names what is not there": [head(["msg_1"])],
    "has a head of another session": [{ uuid: SESSION, json: JSON.stringify({ format: 1, session: "ses_2", order: [] }) }],
    "is left over beside a sound session": [...EARLIER_ENTRIES, { uuid: "msg_9", json: "{}" }],
  };

  test.each(Object.entries(spoiled))("an entry that %s ends the run before any model call", async (_name, entries) => {
    const { result, launched } = await ran(keeping([]), { store: memory(entries), resume: resume() });
    expect(result).toMatchObject({ ok: false, failure: { kind: "store-failed" } });
    expect(launched).toBe(0);
  });

  test("a head of another format is refused with a text that says so", async () => {
    const { result } = await ran(keeping([]), { store: memory([head([], 2)]), resume: resume() });
    expect(result).toMatchObject({ ok: false, failure: { kind: "store-failed", reason: expect.stringContaining("another version of the format: it says 2, this version reads 1") } });
  });

  test("a store that cannot be read ends the run as store-failed", async () => {
    const store: TranscriptStore = { ...memory(), load: async () => Promise.reject(new Error(`no line ${KEY}`)) };
    const { result, launched } = await ran(keeping([]), { store, resume: resume() });
    expect(result).toMatchObject({ ok: false, failure: { kind: "store-failed", reason: expect.stringContaining("[redacted]") } });
    expect(launched).toBe(0);
  });

  test("a child that answers with another session is not believed", async () => {
    const child = fakeChild((message, fake) => message.type === "init" && fake.say({ type: "ready", tools: [TOOL], session: "ses_other" }));
    const { result } = await ran(child, { store: memory(EARLIER_ENTRIES), resume: resume() });
    expect(result).toMatchObject({ ok: false, failure: { kind: "unparsable" } });
  });
});

describe("the folders of a run in stored text", () => {
  const places = placesOf({ cwd: "/w", home: "/w/home", configDir: "/c", tmpDir: "/t" });

  test("a whole folder is taken out, the longest first, and a longer name stays", () => {
    const text = "/w/a, /w/home/x, /world, /w.txt, /w. and at /w";
    const away = places.away(text);
    expect(away).toBe("\uE000cwd\uE001/a, \uE000home\uE001/x, /world, /w.txt, \uE000cwd\uE001. and at \uE000cwd\uE001");
    expect(places.back(away)).toBe(text);
  });
});
