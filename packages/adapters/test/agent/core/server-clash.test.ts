// Two servers must never share a tool name: the run is refused before anything starts.
import { describe, expect, test } from "bun:test";
import type { AgentOptions } from "../../../src/agent/types.ts";
import { claudeSdkEngine } from "../../../src/claude/engines/sdk.ts";
import { secret } from "../../../src/core/secret.ts";
import { createRuntime } from "../../../src/runtime/index.ts";
import { fakeClaudeQuery, fakeFs, fakeHarness } from "../../../src/testing/index.ts";

const DIRS = { cwd: "/w", home: "/w/h", configDir: "/w/c", tmpDir: "/w/t" };

interface Server {
  readonly name: string;
  readonly allow?: readonly string[];
}

const options = (servers: readonly Server[]): AgentOptions => ({
  credential: { mode: "api-key", key: secret("sk-placeholder"), baseUrl: "http://127.0.0.1:1" },
  dirs: DIRS,
  tools: { builtins: "off", mcp: servers.map(({ name, allow }, at) => ({ name, url: `http://127.0.0.1:1/${at}`, bearer: null, allow: allow ?? [] })), settings: "none" },
  env: { kind: "closed", set: { PATH: "/usr/bin" } },
});

function claude(servers: readonly Server[]) {
  const query = fakeClaudeQuery([]);
  const runtime = createRuntime({ source: {}, fs: fakeFs({ dirs: Object.values(DIRS) }), agentEngines: { claude: claudeSdkEngine({ query }) } });
  return { agent: runtime.agent("claude", options(servers)), query };
}

const REFUSED: readonly (readonly [string, readonly Server[]])[] = [
  ["two names the program reads as one word", [{ name: "a b" }, { name: "a.b" }]],
  ["a name whose prefix starts with the prefix of another", [{ name: "a" }, { name: "a__b" }]],
  ["the same pair in the other order", [{ name: "a__b" }, { name: "a" }]],
  ["the same name twice", [{ name: "a" }, { name: "a" }]],
  ["a name that holds the separator, with no allow list", [{ name: "a__b" }]],
  ["a name whose end runs into the separator, with no allow list", [{ name: "a_" }]],
  ["two entries of one allow list that become the same word", [{ name: "a", allow: ["a.b", "a b"] }]],
];

const ACCEPTED: readonly (readonly [string, readonly Server[]])[] = [
  ["a name that holds the separator, with its tools listed", [{ name: "a__b", allow: ["x"] }]],
  ["a and ab", [{ name: "a" }, { name: "ab" }]],
  ["the same tool word on two servers", [{ name: "a", allow: ["x.y"] }, { name: "b", allow: ["x y"] }]],
  ["one entry of an allow list twice", [{ name: "a", allow: ["x", "x"] }]],
];

describe("servers whose tools could not be told apart", () => {
  for (const [name, servers] of REFUSED) {
    test(`${name}: refused before anything starts`, () => {
      const out = claude(servers);
      expect(out.agent).toMatchObject({ ok: false, failure: { kind: "invalid-config", field: "tools.mcp" } });
      expect(out.query.calls).toEqual([]);
    });
  }

  for (const [name, servers] of ACCEPTED) {
    test(`${name}: accepted`, () => {
      expect(claude(servers).agent.ok).toBe(true);
    });
  }

  test("a driver that states no tool naming prefixes nothing, so nothing clashes", () => {
    const harness = fakeHarness();
    const runtime = createRuntime<"parrot">({ drivers: { parrot: harness.driver }, source: {}, fs: fakeFs({ dirs: Object.values(DIRS) }) });
    expect(runtime.agent("parrot", options([{ name: "a" }, { name: "a__b" }])).ok).toBe(true);
  });
});
