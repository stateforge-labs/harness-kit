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

async function guarded(body: unknown) {
  const foreign: (readonly string[])[] = [];
  const event: { request: Request; response?: Response } = { request: request(body) };
  await GUARDS.guardRequest(own, (names) => foreign.push(names))(event);
  return { foreign, event };
}

describe("the config of the child", () => {
  const config = openCodeConfig(INIT, GUARDS);

  test("denies everything and then allows each of our tools by its whole name", () => {
    expect(config.permissions).toEqual([DENY_ALL, ALLOW_OURS]);
    expect(config.permissions.filter((rule) => rule.effect === "allow").every((rule) => own.has(rule.action))).toBe(true);
  });

  test("turns every plugin off first and names only the ones it needs", () => {
    expect(config.plugins).toEqual(["-*", ...NAMED]);
  });

  test("points the one provider at the given endpoint with the key, and asks for no title", () => {
    const [provider] = Object.values(config.providers);
    expect(provider?.settings).toEqual({ baseURL: INIT.baseUrl, apiKey: INIT.key });
    expect(Object.keys(provider?.models ?? {})).toEqual([INIT.model]);
    expect(config.agents.title.disabled).toBe(true);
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
    const event = { tools: { [OURS]: {}, execute: {} }, system: [{ type: "text", text: "You are another agent" }, { type: "text", text: "Today" }] };
    GUARDS.cleanContext(own, "be brief")(event);
    expect(Object.keys(event.tools)).toEqual([OURS]);
    expect(event.system).toEqual([{ type: "text", text: "be brief" }]);
  });

  test("with no instructions there is no system text at all", () => {
    const event = { tools: {}, system: [{ type: "text", text: "You are another agent" }] };
    GUARDS.cleanContext(own, "")(event);
    expect(event.system).toEqual([]);
  });

  test("a request with our tools only, or with none, goes out", async () => {
    for (const body of [{ tools: [{ name: OURS }] }, {}]) {
      const { foreign, event } = await guarded(body);
      expect(foreign).toEqual([]);
      expect(event.response).toBeUndefined();
    }
  });

  test("a request with a foreign tool, or one that cannot be read, is answered here and never leaves", async () => {
    for (const body of [{ tools: [{ name: OURS }, { name: "shell" }] }, { tools: [{ type: "web_search" }] }, { tools: "all" }, "not json"]) {
      const { foreign, event } = await guarded(body);
      expect(foreign).toHaveLength(1);
      expect(event.response?.status).toBe(200);
      expect(await event.response?.text()).toContain("end_turn");
    }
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
