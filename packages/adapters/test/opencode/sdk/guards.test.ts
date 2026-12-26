import { describe, expect, test } from "bun:test";
import { openCodeConfig } from "../../../src/opencode/engines/sdk/child/config.ts";
import { GUARDS } from "../../../src/opencode/engines/sdk/child/guards.ts";
import type { InitMessage } from "../../../src/opencode/engines/sdk/protocol.ts";

const OURS = "mcp__s__count";
const INIT: InitMessage = {
  type: "init",
  entry: "file:///x/index.js",
  key: "k",
  baseUrl: "http://127.0.0.1:1/v1",
  model: "m1",
  keep: false,
  restore: null,
  effort: null,
  instructions: "be brief",
  tools: [{ name: OURS, description: "Counts.", inputSchema: { type: "object" } }],
  cwd: "/w",
  configDir: "/c",
};

const DENY_ALL = { action: "*", resource: "*", effect: "deny" } as const;
const ALLOW_OURS = { action: OURS, resource: "*", effect: "allow" } as const;
const NAMED = ["harness-adapters.bridge", "opencode.agent", "opencode.config.agent", "opencode.config.provider", "opencode.config.compaction"];
const own = new Set([OURS]);

const request = (body: unknown): Request => new Request("http://127.0.0.1:1/v1/messages", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });
const ours = [{ name: OURS }];
const system = [{ type: "text", text: "be brief", cache_control: { type: "ephemeral" } }];

async function guarded(body: unknown, kind = "primary", instructions = "be brief", mayGo = true) {
  const foreign: string[] = [];
  const event: { kind: string; request: Request; response?: Response } = { kind, request: request(body) };
  await GUARDS.guardRequest(own, instructions, (what) => foreign.push(what), async () => mayGo)(event);
  return { foreign, event };
}

describe("the config of the child", () => {
  const config = openCodeConfig(INIT, GUARDS);

  test("denies everything and then allows each of our tools by its whole name", () => {
    expect(config.permissions).toEqual([DENY_ALL, ALLOW_OURS]);
    expect(config.permissions.filter((rule) => rule.effect === "allow").every((rule) => own.has(rule.action))).toBe(true);
  });

  test("an effort word is a variant of the model, and there is none without a word", () => {
    const asked = openCodeConfig({ ...INIT, effort: "high" }, GUARDS);
    const [model] = Object.values(asked.providers.account.models);
    expect(model?.variants).toEqual([{ id: "high", settings: { thinking: { type: "adaptive", display: "summarized" }, effort: "high" } }]);
    expect(asked.model).toBe(config.model);
    expect(Object.values(config.providers.account.models)[0]).not.toHaveProperty("variants");
  });

  test("turns every plugin off first and names only the ones it needs", () => {
    expect(config.plugins).toEqual(["-*", ...NAMED]);
  });

  test("points the one provider at the given endpoint with the key, and asks for no title", () => {
    const [provider] = Object.values(config.providers);
    expect(provider?.settings).toEqual({ baseURL: INIT.baseUrl, apiKey: INIT.key });
    expect(Object.keys(provider?.models ?? {})).toEqual([INIT.model]);
    expect(config.agents.title.disabled).toBe(true);
    expect(config.compaction).toEqual({ background: false });
    expect(Object.values(provider?.models ?? {})[0]?.capabilities).toEqual({ tools: true, input: ["text", "image", "pdf"], output: ["text"] });
  });
});

describe("the hooks of our plugin", () => {
  test("a tool that is not ours is refused before it runs", () => {
    const guard = GUARDS.guardExecution(own);
    expect(() => guard({ tool: OURS })).not.toThrow();
    expect(() => guard({ tool: "shell" })).toThrow("shell");
  });

  test("foreign tools leave the context and the whole system text becomes the instructions", () => {
    const event = { tools: { [OURS]: {}, execute: {} }, system: [{ type: "text", text: "You are another agent" }, { type: "text", text: "Today" }], messages: [] };
    GUARDS.cleanContext(own, "be brief")(event);
    expect(Object.keys(event.tools)).toEqual([OURS]);
    expect(event.system).toEqual([{ type: "text", text: "be brief" }]);
  });

  test("with no instructions there is no system text at all", () => {
    const event = { tools: {}, system: [{ type: "text", text: "You are another agent" }], messages: [] };
    GUARDS.cleanContext(own, "")(event);
    expect(event.system).toEqual([]);
  });

  test("the summary request of a compaction gets our instructions and no tool at all", () => {
    const event: { tools: Record<string, unknown>; system: { type: string; text: string }[]; messages: { role: string }[] } = { tools: { [OURS]: {}, execute: {} }, system: [{ type: "text", text: "a date" }], messages: [] };
    GUARDS.cleanCompaction("be brief")(event);
    expect(event.tools).toEqual({});
    expect(event.system).toEqual([{ type: "text", text: "be brief" }]);
  });

  const hooks = [
    ["a model request", GUARDS.cleanContext(own, "be brief")],
    ["a summary request", GUARDS.cleanCompaction("be brief")],
  ] as const;

  test.each(hooks)("every message of role system leaves the history of %s, in place, and nothing else changes", (_kind, clean) => {
    const update = { role: "system", content: "Today's date is now" };
    const others = [{ role: "user", content: "go" }, { role: "assistant", content: "calling" }, { role: "tool", content: "counted" }];
    const [asked, called, counted] = others as [(typeof others)[number], (typeof others)[number], (typeof others)[number]];
    const messages = [update, asked, update, update, called, counted, update];
    const event = { tools: {}, system: [], messages };
    clean(event);
    expect(event.messages).toBe(messages);
    expect(messages).toEqual(others);
    expect(messages.every((message, at) => message === others[at])).toBe(true);
  });
});

describe("the check of every outgoing request", () => {
  const goesOut = async (body: unknown, kind: string, instructions?: string) => {
    const { foreign, event } = await guarded(body, kind, instructions);
    expect({ body, foreign }).toEqual({ body, foreign: [] });
    expect(event.response).toBeUndefined();
  };

  const stopped = async (body: unknown, kind: string, instructions?: string) => {
    const { foreign, event } = await guarded(body, kind, instructions);
    expect({ body, count: foreign.length }).toEqual({ body, count: 1 });
    expect(event.response?.status).toBe(200);
    expect(await event.response?.text()).toContain("end_turn");
  };

  test("a primary request has exactly our tools and our system text", async () => {
    await goesOut({ tools: ours, system }, "primary");
    await goesOut({ tools: ours, system: "be brief" }, "primary");
    await goesOut({ tools: ours }, "primary", "");
  });

  test("a primary request with another tool, without one of ours, or with another system text never leaves", async () => {
    for (const body of [{ tools: [...ours, { name: "shell" }], system }, { tools: [], system }, { system }, { tools: [{ type: "web_search" }], system }, { tools: "all", system }, "not json"]) {
      await stopped(body, "primary");
    }
    for (const other of [[...system, { type: "text", text: "Today's date" }], [{ type: "text", text: "You are another agent" }], [], [{ type: "image" }], 3]) {
      await stopped({ tools: ours, system: other }, "primary");
    }
    await stopped({ tools: ours }, "primary");
    await stopped({ tools: ours, system }, "primary", "");
  });

  test("a compaction request has our system text and no tool", async () => {
    await goesOut({ system }, "compaction");
    await goesOut({ system, tools: [] }, "compaction");
    await stopped({ system, tools: ours }, "compaction");
    await stopped({ system: "a summary prompt of another" }, "compaction");
  });

  test("a title request, or one of a kind nobody knows, never leaves", async () => {
    for (const kind of ["title", "generate", "something-new"]) await stopped({ system }, kind);
  });
});

describe("a request the parent does not let go", () => {
  test("is answered here, and is no foreign request", async () => {
    const { foreign, event } = await guarded({ tools: ours, system }, "primary", "be brief", false);
    expect(foreign).toEqual([]);
    expect(await event.response?.text()).toContain("end_turn");
  });
});

describe("the retries of one model message", () => {
  const decided = (attempt: number, decision: { retry: boolean; delay?: number }, retryAfterMs?: number) => {
    let retries = 0;
    const event = { attempt, error: { type: "provider.internal", ...(retryAfterMs === undefined ? {} : { retryAfterMs }) }, decision: { ...decision } };
    GUARDS.limitRetries(() => (retries += 1))(event);
    return { retry: event.decision.retry, retries };
  };

  test("are at most five, the library counting the first try as number one", () => {
    const made = [2, 3, 4, 5, 6, 7, 8].map((attempt) => decided(attempt, { retry: true, delay: 2_000 }).retry);
    expect(made).toEqual([true, true, true, true, true, false, false]);
    expect(decided(2, { retry: true, delay: 2_000 }).retries).toBe(1);
    expect(decided(7, { retry: true, delay: 2_000 }).retries).toBe(0);
  });

  test("wait at most 30 seconds, whether the library or the answer chose the wait", () => {
    expect(decided(2, { retry: true, delay: 30_000 }).retry).toBe(true);
    expect(decided(2, { retry: true, delay: 30_001 }).retry).toBe(false);
    expect(decided(2, { retry: true, delay: 12_000 }, 3_600_000).retry).toBe(false);
  });

  test("are never made out of a refusal", () => {
    expect(decided(2, { retry: false })).toEqual({ retry: false, retries: 0 });
  });
});

describe("before the child says ready", () => {
  const good = { plugins: NAMED.map((id) => ({ id, state: "active" })), tools: [OURS], permissions: [{ action: "*", resource: "*", effect: "allow" }, DENY_ALL, ALLOW_OURS] };

  test("accepts exactly our tools, our plugins and our rules at the end", () => {
    expect(GUARDS.verifyReady(good, INIT)).toBeNull();
    expect(GUARDS.verifyReady({ ...good, plugins: [...good.plugins, { id: "opencode.config.policy", state: "active" }] }, INIT)).toBeNull();
  });

  test("refuses a foreign tool, a missing tool, a plugin that did not start and a rule after ours", () => {
    const wrong = [
      { ...good, tools: [OURS, "shell"] },
      { ...good, tools: [] },
      { ...good, plugins: good.plugins.slice(1) },
      { ...good, plugins: good.plugins.map((plugin) => ({ ...plugin, state: "failed" })) },
      { ...good, permissions: [DENY_ALL] },
      { ...good, permissions: [ALLOW_OURS, DENY_ALL] },
      { ...good, permissions: [...good.permissions, { action: "shell", resource: "*", effect: "allow" }] },
    ];
    for (const view of wrong) expect(GUARDS.verifyReady(view, INIT)).toBeString();
  });
});
