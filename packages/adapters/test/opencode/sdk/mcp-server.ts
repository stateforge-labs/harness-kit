import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface ListedTool {
  readonly name: string;
  readonly description?: string;
}

export interface McpSetup {
  /** The tools, as the pages `tools/list` gives one after the other. */
  readonly pages?: readonly (readonly ListedTool[])[];
  readonly result?: (name: string) => unknown;
  /** Every request is redirected there. */
  readonly redirect?: string;
  /** Every request is refused with this status. */
  readonly status?: number;
  /** A tool call is heard and never answered. */
  readonly holdCalls?: boolean;
  /** No request is ever answered. */
  readonly silent?: boolean;
}

export interface McpServerUnderTest {
  readonly url: string;
  readonly methods: string[];
  readonly authorizations: (string | undefined)[];
  readonly calls: { readonly name: string; readonly arguments: unknown }[];
  readonly asked: Promise<void>;
  hears(method: string): Promise<void>;
  close(): Promise<void>;
}

const schema = { type: "object", properties: { n: { type: "number" } } };

function bodyOf(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let text = "";
    request.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
    request.on("end", () => resolve(text));
  });
}

export async function mcpServer(setup: McpSetup = {}): Promise<McpServerUnderTest> {
  const pages = setup.pages ?? [[{ name: "count", description: "Counts one call." }]];
  const methods: string[] = [];
  const authorizations: (string | undefined)[] = [];
  const calls: { name: string; arguments: unknown }[] = [];
  let heard: () => void = () => {};
  const asked = new Promise<void>((resolve) => (heard = resolve));

  const waiting: (() => void)[] = [];
  const hears = async (method: string): Promise<void> => {
    while (!methods.includes(method)) await new Promise<void>((resolve) => waiting.push(resolve));
  };

  const resultOf = (method: string, params: Record<string, unknown>): unknown => {
    if (method === "initialize") return { protocolVersion: params["protocolVersion"], capabilities: { tools: {} }, serverInfo: { name: "under-test", version: "1.0.0" } };
    if (method === "tools/list") {
      const at = Number(params["cursor"] ?? 0);
      const next = at + 1 < pages.length ? { nextCursor: String(at + 1) } : {};
      return { tools: (pages[at] ?? []).map((tool) => ({ ...tool, inputSchema: schema })), ...next };
    }
    if (method === "tools/call") {
      const name = String(params["name"]);
      calls.push({ name, arguments: params["arguments"] });
      return setup.result?.(name) ?? { content: [{ type: "text", text: "counted" }] };
    }
    return {};
  };

  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    authorizations.push(request.headers.authorization);
    heard();
    if (setup.silent === true) return;
    if (setup.redirect !== undefined) return void response.writeHead(307, { location: setup.redirect }).end();
    if (setup.status !== undefined) return void response.writeHead(setup.status).end(String(request.headers.authorization));
    if (request.method !== "POST") return void response.writeHead(405).end();
    const message = JSON.parse(await bodyOf(request)) as { id?: unknown; method?: string; params?: Record<string, unknown> };
    methods.push(message.method ?? "");
    waiting.splice(0).forEach((resolve) => resolve());
    if (message.id === undefined) return void response.writeHead(202).end();
    if (setup.holdCalls === true && message.method === "tools/call") return void resultOf(message.method, message.params ?? {});
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: resultOf(message.method ?? "", message.params ?? {}) }));
  };

  const server = createServer((request, response) => void answer(request, response));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const close = (): Promise<void> =>
    new Promise((done) => {
      server.close(() => done());
      server.closeAllConnections();
    });
  return { url: `http://127.0.0.1:${port}/mcp`, methods, authorizations, calls, asked, hears, close };
}
