import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { McpEndpoint } from "../../../src/core/policy.ts";
import { secret } from "../../../src/core/secret.ts";
import { openMcpTools } from "../../../src/opencode/engines/sdk/mcp-tools.ts";
import type { RunToolHost } from "../../../src/opencode/engines/sdk/tool-host.ts";
import { mcpServer, type McpServerUnderTest, type McpSetup } from "./mcp-server.ts";
import { runInput } from "./run-input.ts";

const BEARER = `test-bearer-${randomUUID()}`;
const servers: McpServerUnderTest[] = [];
const hosts: RunToolHost[] = [];

async function server(setup: McpSetup = {}): Promise<McpServerUnderTest> {
  const made = await mcpServer(setup);
  servers.push(made);
  return made;
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.close()));
  await Promise.all(servers.splice(0).map((made) => made.close()));
});

interface Asked {
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

function open(endpoints: readonly McpEndpoint[], asked: Asked = {}) {
  const input = runInput({ options: { tools: { builtins: "off", mcp: endpoints, settings: "none" } }, start: asked.limit === undefined ? {} : { limits: { mcpOutputTokens: asked.limit } } });
  return openMcpTools({ ...input, env: { ...input.env, AGENT_MCP_BEARER_0: BEARER }, secrets: [...input.secrets, BEARER], redact: (text) => text.replaceAll(BEARER, "[redacted]") }, asked.signal ?? new AbortController().signal);
}

const endpoint = (url: string, name = "counter", allow: readonly string[] = []): McpEndpoint => ({ name, url, bearer: secret(BEARER), allow });

async function opened(setup: McpSetup = {}, allow: readonly string[] = [], asked: Asked = {}) {
  const made = await server(setup);
  const host = await open([endpoint(made.url, "counter", allow)], asked);
  if (!host.ok) throw new Error(host.failure.message);
  hosts.push(host.value);
  return { server: made, host: host.value };
}

const run = (host: RunToolHost, name = "mcp__counter__count", input: unknown = { n: 1 }) => host.call(name, input as never, new AbortController().signal);
const text = (value: string) => ({ type: "text", text: value });
const returning = async (result: unknown, asked: Asked = {}) => run((await opened({ result: () => result }, [], asked)).host);

describe("the tools of the MCP servers of a run", () => {
  test("with no server there is no tool", async () => {
    const host = await open([]);
    expect(host.ok && host.value.tools).toEqual([]);
  });

  test("every page is read, and the model sees the server and the tool in the name", async () => {
    const { server: made, host } = await opened({ pages: [[{ name: "one" }], [{ name: "two" }], [{ name: "three.x", description: "Third." }]] });
    expect(host.tools.map((tool) => tool.name)).toEqual(["mcp__counter__one", "mcp__counter__two", "mcp__counter__three_x"]);
    expect(host.tools[2]).toMatchObject({ description: "Third.", inputSchema: { type: "object" } });
    expect(made.methods.filter((method) => method === "tools/list")).toHaveLength(3);
    expect(host.runTools).toEqual({ servers: [{ server: "counter", prefix: "mcp__counter__" }], finishingTool: null });
    expect(made.authorizations.every((header) => header === `Bearer ${BEARER}`)).toBe(true);
  });

  test("an allow list leaves only what it names", async () => {
    const { host } = await opened({ pages: [[{ name: "one" }, { name: "two" }]] }, ["two"]);
    expect(host.tools.map((tool) => tool.name)).toEqual(["mcp__counter__two"]);
  });

  test("the allow list compares the server's own names, not the words the model sees", async () => {
    const names = ["a.b", "a b", "a_b"];
    for (const allowed of names) {
      const { server: made, host } = await opened({ pages: [names.map((name) => ({ name }))] }, [allowed]);
      expect(host.tools.map((tool) => tool.name)).toEqual(["mcp__counter__a_b"]);
      await run(host, "mcp__counter__a_b");
      expect(made.calls.map((call) => call.name)).toEqual([allowed]);
    }
    for (const [listed, allowed] of [["a b", "a.b"], ["a.b", "a_b"], ["a_b", "a b"]] as const) {
      const { host } = await opened({ pages: [[{ name: listed }]] }, [allowed]);
      expect(host.tools).toEqual([]);
    }
  });

  test("a call reaches the server under the server's own name, and its text comes back", async () => {
    const { server: made, host } = await opened({ pages: [[{ name: "three.x" }]] });
    expect(await run(host, "mcp__counter__three_x")).toEqual({ ok: true, content: [text("counted")] as never });
    expect(made.calls).toEqual([{ name: "three.x", arguments: { n: 1 } }]);
  });

  test("a name the run does not have reaches no server", async () => {
    const { server: made, host } = await opened();
    expect(await run(host, "mcp__counter__other")).toMatchObject({ ok: false });
    expect(made.calls).toEqual([]);
  });
});

describe("what a run refuses before the first model call", () => {
  const failure = async (endpoints: readonly McpEndpoint[]) => {
    const host = await open(endpoints);
    if (host.ok) throw new Error("it opened");
    return host.failure;
  };

  test("a server that cannot be reached, or that refuses, is named, and the bearer is in no text", async () => {
    const gone = await server();
    await gone.close();
    for (const made of [gone, await server({ status: 401 })]) {
      const failed = await failure([endpoint(made.url)]);
      expect(failed).toMatchObject({ kind: "tool-server-failed", server: "counter" });
      expect(JSON.stringify(failed)).not.toContain(BEARER);
    }
  });

  test("a redirect is not followed, so the bearer reaches no other place", async () => {
    const other = await server();
    const redirecting = await server({ redirect: other.url });
    expect(await failure([endpoint(redirecting.url)])).toMatchObject({ kind: "tool-server-failed" });
    expect(redirecting.authorizations.length).toBeGreaterThan(0);
    expect(other.authorizations).toEqual([]);
  });

  test("tools or servers that would share a name, and a name over 128 characters", async () => {
    const same = await server({ pages: [[{ name: "a.b" }], [{ name: "a_b" }]] });
    expect(await failure([endpoint(same.url)])).toMatchObject({ kind: "invalid-config", field: "tools.mcp" });
    const one = await server();
    expect(await failure([endpoint(one.url, "s.x"), endpoint(one.url, "s_x")])).toMatchObject({ kind: "invalid-config", field: "tools.mcp" });
    const long = await server({ pages: [[{ name: "t".repeat(115) }]] });
    expect(await failure([endpoint(long.url, "counter")])).toMatchObject({ kind: "invalid-config", field: "tools.mcp", message: expect.stringContaining("128") as never });
    const fits = await server({ pages: [[{ name: "t".repeat(114) }]] });
    const host = await open([endpoint(fits.url)]);
    expect(host.ok && host.value.tools[0]?.name.length).toBe(128);
  });

  test("a server over standard input and output", async () => {
    expect(await failure([{ kind: "stdio", name: "local", command: "/bin/true", args: [], env: {}, allow: [] }])).toMatchObject({ kind: "invalid-config", field: "tools.mcp" });
  });

  test("a cancel while a server does not answer ends the opening as cancelled", async () => {
    const made = await server({ silent: true });
    const stop = new AbortController();
    const host = open([endpoint(made.url)], { signal: stop.signal });
    await made.asked;
    stop.abort();
    expect(await host).toMatchObject({ ok: false, failure: { kind: "cancelled" } });
  });
});

describe("what a tool gives back", () => {
  test("an error of the tool is an error for the model", async () => {
    expect(await returning({ isError: true, content: [text("no such row")] })).toEqual({ ok: false, content: [text("no such row")] as never });
  });

  test("text, images, documents, plain text files and embedded text are carried", async () => {
    const content = [
      text("a"),
      { type: "image", mimeType: "image/png", data: "AAAA" },
      { type: "resource", resource: { uri: "file:///doc", text: "inside" } },
      { type: "resource", resource: { uri: "doc://2", mimeType: "application/pdf", blob: "BBBB" } },
      { type: "resource", resource: { uri: "doc://3", mimeType: "text/plain", blob: Buffer.from("plain words").toString("base64") } },
    ];
    expect(await returning({ content })).toEqual({
      ok: true,
      content: [text("a"), { type: "file", mime: "image/png", data: "AAAA" }, text("inside"), { type: "file", mime: "application/pdf", data: "BBBB" }, text("plain words")] as never,
    });
  });

  test("what cannot be carried is named at the end, and the call stays as good as the server said", async () => {
    const others = [
      [{ type: "audio", mimeType: "audio/wav", data: "AAAA" }, "audio/wav"],
      [{ type: "image", mimeType: "image/tiff", data: "AAAA" }, "image/tiff"],
      [{ type: "resource", resource: { uri: "z://1", mimeType: "application/zip", blob: "AAAA" } }, "application/zip"],
      [{ type: "hologram" }, "hologram"],
    ] as const;
    for (const [block, kind] of others) {
      for (const [isError, ok] of [[false, true], [true, false]] as const) {
        const answered = await returning({ isError, content: [text("kept"), block] });
        expect(answered.ok).toBe(ok);
        expect(answered.content.map((part) => part.type)).toEqual(["text", "text"]);
        expect(answered.content[0]).toEqual(text("kept") as never);
        const note = JSON.stringify(answered.content.at(-1));
        expect(note).toContain("cannot carry");
        expect(note).toContain(kind);
        expect(note.includes("went well")).toBe(ok);
      }
    }
  });

  test("a good call of which nothing can be carried is still a good call that says so", async () => {
    const answered = await returning({ content: [{ type: "audio", mimeType: "audio/wav", data: "AAAA" }] });
    expect(answered.ok).toBe(true);
    expect(JSON.stringify(answered.content)).toContain("went well");
    expect(JSON.stringify(answered.content)).toContain("audio/wav");
  });

  test("a link becomes plain text: its name, address and description, never a file", async () => {
    const answered = await returning({
      content: [
        { type: "resource_link", uri: "http://images.example/a.png", name: "a picture", mimeType: "image/png", description: "one red dot" },
        { type: "resource_link", uri: "file:///etc/x", name: "x" },
      ],
    });
    expect(answered.ok).toBe(true);
    expect(answered.content.map((part) => part.type)).toEqual(["text", "text"]);
    const [first, second] = answered.content as unknown as readonly { readonly text: string }[];
    for (const wanted of ["a picture", "http://images.example/a.png", "one red dot"]) expect(first?.text).toContain(wanted);
    for (const wanted of ["x", "file:///etc/x"]) expect(second?.text).toContain(wanted);
  });

  test("an error carries text only, and says which files it leaves out", async () => {
    const answered = await returning({ isError: true, content: [text("bad"), { type: "image", mimeType: "image/png", data: "AAAA" }] });
    expect(answered.ok).toBe(false);
    expect(answered.content.every((part) => part.type === "text")).toBe(true);
    expect(JSON.stringify(answered.content)).toContain("image/png");
  });

  test("a result is never empty: the structured content, or a line that says there is nothing", async () => {
    expect(await returning({ content: [], structuredContent: { rows: 2 } })).toEqual({ ok: true, content: [text('{"rows":2}')] as never });
    for (const content of [[], [text("")]]) {
      const answered = await returning({ content });
      expect(answered.content).toHaveLength(1);
      expect((answered.content[0] as { text: string }).text).not.toBe("");
    }
  });

  test("the output limit cuts the text and says so, for errors too", async () => {
    for (const isError of [false, true]) {
      const answered = await returning({ isError, content: [text("a".repeat(30)), text("b".repeat(30))] }, { limit: 10 });
      const [first, second, note] = answered.content as unknown as readonly { readonly text: string }[];
      expect([first?.text, second?.text]).toEqual(["a".repeat(30), "b".repeat(10)]);
      expect(note?.text).toContain("10 tokens");
      expect(note?.text).toContain("60");
      expect(answered.ok).toBe(!isError);
    }
    expect(await returning({ content: [text("short")] }, { limit: 10 })).toEqual({ ok: true, content: [text("short")] as never });
  });

  test("a call that is given up is cancelled at the server", async () => {
    let waits: () => void = () => {};
    const waiting = new Promise<void>((resolve) => (waits = resolve));
    const { server: made, host } = await opened({ result: () => (waits(), undefined), holdCalls: true });
    const stop = new AbortController();
    const answered = host.call("mcp__counter__count", {}, stop.signal);
    await waiting;
    stop.abort();
    expect((await answered).ok).toBe(false);
    await made.hears("notifications/cancelled");
  });

  test("a server that goes away during the run is an error of the call", async () => {
    const { server: made, host } = await opened();
    await made.close();
    const answered = await run(host);
    expect(answered.ok).toBe(false);
    expect(JSON.stringify(answered)).not.toContain(BEARER);
  });
});
