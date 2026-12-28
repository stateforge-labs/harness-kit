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

const wrapped = (type: string, uuid: string, more: Readonly<Record<string, unknown>>): StoreEntry => ({ uuid, json: JSON.stringify({ type, uuid, ...more }) });
const stored = (message: { readonly id: string }, uuid = `u-${message.id}`): StoreEntry => wrapped("message", uuid, { message });
const head = (order: readonly string[], format = 1, session = SESSION): StoreEntry => wrapped("head", `u-head-${session}-${format}-${order.join("-")}`, { format, session, order });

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
interface Parsed {
  readonly type: string;
  readonly uuid: string;
  readonly format?: number;
  readonly session?: string;
  readonly message?: { readonly id: string; readonly text?: string; readonly content?: readonly { readonly text?: string }[] };
  readonly order?: readonly string[];
}

const parsed = (entry: StoreEntry | undefined): Parsed => JSON.parse(entry?.json ?? "null") as Parsed;
const typesOf = (store: Memory): string[] => store.entries.map((entry) => parsed(entry).type);
const uuidOf = (store: Memory, id: string): string | undefined => store.entries.findLast((entry) => parsed(entry).message?.id === id)?.uuid;
/** The message ids that the last head names, through the entries it names. */
const namedBy = (store: Memory): (string | undefined)[] => {
  const ids = new Map(store.entries.map((entry) => [entry.uuid, parsed(entry).message?.id]));
  return (parsed(store.entries.findLast((entry) => parsed(entry).type === "head")).order ?? []).map((uuid) => ids.get(uuid));
};
const sessions = (events: readonly AgentEvent[]) => events.filter((event) => event.kind === "session");

describe("what a run writes to the store", () => {
  test("one entry for each message and one for the head, without the folders of the run or the key", async () => {
    const all = [user("msg_1", `go in /work, not /workshop, with ${KEY}`), answer("msg_2", { type: "reasoning", text: "hm", native: SIGNED }, call("completed"), words(""))];
    const store = memory();
    const { result, events } = await ran(keeping(save(all.slice(0, 1)), save(all, all.slice(1))), { store });
    expect(result.ok).toBe(true);
    expect(typesOf(store)).toEqual(["message", "head", "message", "head"]);
    expect(store.entries.map((entry) => parsed(entry).uuid)).toEqual(store.entries.map((entry) => entry.uuid));
    expect(new Set(store.entries.map((entry) => entry.uuid)).size).toBe(4);
    const order = [uuidOf(store, "msg_1"), uuidOf(store, "msg_2")];
    expect(parsed(store.entries.at(-1))).toEqual({ type: "head", uuid: store.entries.at(-1)?.uuid ?? "", format: 1, session: SESSION, order: order as string[] });
    expect(store.keys[0]).toEqual({ projectKey: "opencode", sessionId: SESSION });
    const text = store.entries.map((entry) => entry.json).join("\n");
    expect([text.includes(KEY), text.includes("/work/"), text.includes("/workshop"), text.includes("be brief")]).toEqual([false, false, true, false]);
    expect(parsed(store.entries[2]).message?.content).toHaveLength(2);
    expect(sessions(events)).toEqual([
      { kind: "session", id: SESSION as never, checkpoint: null },
      { kind: "session", id: SESSION as never, checkpoint: uuidOf(store, "msg_2") as string },
    ]);
  });

  test("what is not finished is left out, and a provider's answer to a failed call too", async () => {
    const running = answer("msg_2", call("running"));
    const refused = { ...answer("msg_3", words("no")), error: { type: "provider.auth", message: "no", status: 401, response: { body: "private" } } };
    const unfinished = { ...answer("msg_4", words("half")), time: { created: 2 } };
    const all = [user("msg_1", "go"), running, refused, unfinished, { id: "msg_5", type: "idle", time: { created: 4 }, outcome: "failed" }];
    const store = memory();
    await ran(keeping(save(all)), { store });
    expect(namedBy(store)).toEqual(["msg_1", "msg_3"]);
    expect(store.entries.map((entry) => entry.json).join()).not.toContain("private");
  });

  const told = (id: string, type: string, more: Readonly<Record<string, unknown>> = {}) => ({ id, type, time: { created: 1 }, ...more });

  test("a message that says nothing to the model is left out", async () => {
    const silent = [told("msg_2", "agent-switched", { agent: "build" }), told("msg_3", "model-switched"), told("msg_4", "idle", { outcome: "succeeded" }), told("msg_5", "compaction", { status: "running" }), told("msg_6", "compaction", { status: "failed" }), told("msg_7", "system", { text: "Today's date is now" })];
    const store = memory();
    const { result } = await ran(keeping(save([user("msg_1", "go"), ...silent])), { store });
    expect(result.ok).toBe(true);
    expect(namedBy(store)).toEqual(["msg_1"]);
  });

  test.each(["skill", "shell", "location-switched", "of-a-later-version"])("a message of type %s ends the run as store-failed, not left out", async (type) => {
    const { result } = await ran(keeping(save([user("msg_1", "go"), told("msg_2", type, { text: "heard by the model" })])), { store: memory() });
    expect(result).toMatchObject({ ok: false, failure: { kind: "store-failed" } });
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
    expect(typesOf(store)).toEqual(["message", "head"]);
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
const UUIDS = IDS.map((id) => `u-${id}`);
const EARLIER_ENTRIES = [...EARLIER.map((message) => stored(message)), head(UUIDS)];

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
    expect(sessions(events)).toEqual([{ kind: "session", id: SESSION as never, checkpoint: "u-msg_4" }]);
  });

  test("a checkpoint drops what came after it, and the next save says so", async () => {
    const store = memory(EARLIER_ENTRIES);
    const next = user("msg_5", "again");
    const child = keeping(save([...EARLIER.slice(0, 2), next], [next]));
    const { result } = await ran(child, { store, resume: resume({ checkpoint: "u-msg_2" }) });
    expect(result.ok).toBe(true);
    expect(restoredOf(child).map((message) => message.id)).toEqual(["msg_1", "msg_2"]);
    expect(namedBy(store)).toEqual(["msg_1", "msg_2", "msg_5"]);
    const after = keeping([]);
    await ran(after, { store, resume: resume() });
    expect(restoredOf(after).map((message) => message.id)).toEqual(["msg_1", "msg_2", "msg_5"]);
  });

  test("an update the library writes again after a resume is not stored", async () => {
    const store = memory(EARLIER_ENTRIES);
    const update = { id: "msg_5", type: "system", time: { created: 1 }, text: "Today's date is now" };
    const next = user("msg_6", "again");
    const { result } = await ran(keeping(save([...EARLIER, update, next], [update, next])), { store, resume: resume() });
    expect(result.ok).toBe(true);
    expect(namedBy(store)).toEqual([...IDS, "msg_6"]);
    expect(store.entries.map((entry) => entry.json).join()).not.toContain("Today's date");
  });

  test("the last head says which revision of a message counts, and what no head names is no fault", async () => {
    const child = keeping([]);
    const later = [stored(user("msg_3", "two, as said last"), "u-late"), head(["u-msg_1", "u-msg_2", "u-late", "u-msg_4"]), stored(user("msg_9", "left"))];
    await ran(child, { store: memory([...EARLIER_ENTRIES, ...later, ...EARLIER_ENTRIES.slice(0, 1)]), resume: resume() });
    expect(restoredOf(child).map((message) => message.text)).toEqual(["one in /work", undefined, "two, as said last", undefined]);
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
    "is not JSON": [{ uuid: "u-msg_1", json: "{" }, head([])],
    "is of a foreign kind": [wrapped("user", "x", {}), head([])],
    "has another field": [stored({ ...user("msg_1", "go"), extra: 1 } as never), head(["u-msg_1"])],
    "has a field beside the message": [wrapped("message", "u-1", { message: user("msg_1", "go"), extra: 1 }), head(["u-1"])],
    "has another uuid than its entry": [{ ...stored(user("msg_1", "go")), uuid: "u-2" }, head(["u-2"])],
    "repeats a uuid with other content": [...EARLIER_ENTRIES, stored(user("msg_1", "other"))],
    "holds a call without a result": [stored(answer("msg_1", call("running"))), head(["u-msg_1"])],
    "names a file outside the message": [stored(fileCall("file:///etc/passwd")), head(["u-msg_2"])],
    "has no head": [stored(user("msg_1", "go"))],
    "has a head that names what is not there": [head(["u-msg_1"])],
    "has a head that names a message twice": [stored(user("msg_1", "go")), stored(user("msg_1", "go"), "u-2"), head(["u-msg_1", "u-2"])],
    "has a head of another session": [head([], 1, "ses_2")],
    "is left over beside a sound session": [...EARLIER_ENTRIES, stored({ id: "msg_9" })],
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

/** A store a consumer may well have. `lose` is a write that did not reach its end. */
interface Consumer extends TranscriptStore {
  lose(): void;
}

function keepsAll(): Consumer {
  return { ...memory(), lose: () => {} };
}

/** Appends only, takes the uuid from inside the JSON, and gives back what it parsed and wrote again, with a type. */
function rewrites(replace: boolean): Consumer {
  const held = new Map<string, string>();
  const take = (entry: StoreEntry): void => {
    const read = JSON.parse(entry.json) as { readonly uuid?: unknown };
    const uuid = typeof read.uuid === "string" ? read.uuid : "";
    if (replace || !held.has(uuid)) held.set(uuid, JSON.stringify({ type: "", ...read }, null, 1));
  };
  return {
    append: async (_key, added) => added.forEach(take),
    load: async () => (held.size === 0 ? null : [...held].map(([uuid, json]) => ({ uuid, json }))),
    listSubkeys: async () => [],
    lose: () => {},
  };
}

function losesTheEnd(): Consumer {
  const batches: (readonly StoreEntry[])[] = [];
  return {
    append: async (_key, added) => void batches.push(added),
    load: async () => (batches.length === 0 ? null : batches.flat()),
    listSubkeys: async () => [],
    lose: () => void batches.push((batches.pop() ?? []).slice(0, -1)),
  };
}

type Restored = { readonly text?: string; readonly content?: readonly { readonly text?: string }[] };
const saidIn = (messages: readonly Restored[]): (string | undefined)[] => messages.map((message) => message.text ?? message.content?.[0]?.text);

async function takenUp(store: TranscriptStore, checkpoint?: string) {
  const child = keeping([]);
  const { result } = await ran(child, { store, resume: resume(checkpoint === undefined ? {} : { checkpoint }) });
  return result.ok ? saidIn(restoredOf(child) as never) : result.failure.kind;
}

describe("a stored session in the stores a consumer may have", () => {
  const STORES: readonly (readonly [string, () => Consumer, boolean])[] = [
    ["keeps all", keepsAll, false],
    ["keeps the first of a uuid it reads from the JSON", () => rewrites(false), false],
    ["keeps the last of a uuid it reads from the JSON", () => rewrites(true), false],
    ["loses the end of the last batch", losesTheEnd, true],
  ];

  test.each(STORES)("a store that %s gives back each checkpoint after other runs went on", async (_name, make, lost) => {
    const store = make();
    const asked = user("msg_1", "go");
    const first = answer("msg_2", words("first"));
    const changed = answer("msg_2", words("first, said again"));
    const written = await ran(keeping(save([asked, first]), save([asked, changed], [changed])), { store });
    const [one, two] = sessions(written.events).flatMap((event) => (event.kind === "session" && event.checkpoint !== null ? [event.checkpoint] : []));
    store.lose();
    expect(await takenUp(store)).toEqual(["go", lost ? "first" : "first, said again"]);

    const next = [user("msg_3", "two"), answer("msg_4", words("second"))];
    const child = keeping(save([asked, first, ...next], next));
    const gone = await ran(child, { store, resume: resume({ checkpoint: one }) });
    expect([gone.result.ok, saidIn(restoredOf(child) as never)]).toEqual([true, ["go", "first"]]);
    expect(await takenUp(store)).toEqual(["go", "first", "two", "second"]);
    expect(await takenUp(store, one)).toEqual(["go", "first"]);
    expect(await takenUp(store, two)).toEqual(lost ? "invalid-config" : ["go", "first, said again"]);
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
