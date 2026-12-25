import { readdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

export const COUNT_TOOL = "count";

const Method = { Initialize: "initialize", ListTools: "tools/list", CallTool: "tools/call" } as const;
const PROC = "/proc";
const PARENT_FIELD = "PPid:";

/** A running MCP server over HTTP on 127.0.0.1 that has one tool and records what reached it. */
export interface CountingMcpServer {
  readonly url: string;
  /** The method of every JSON-RPC request, in order. */
  readonly methods: readonly string[];
  /** The `Authorization` header of every HTTP request. */
  readonly authorizations: readonly (string | undefined)[];
  /** The command lines of this process's descendants, read while a request of the child was in flight. */
  readonly commandLines: ReadonlySet<string>;
  calls(): number;
  close(): Promise<void>;
}

/** The file of one process, or "" when the process is gone. */
function procFile(pid: string, name: string): Promise<string> {
  return Promise.resolve()
    .then(() => readFileSync(join(PROC, pid, name), "utf8"))
    .then(undefined, () => "");
}

async function parentOf(pid: string): Promise<string> {
  const status = await procFile(pid, "status");
  const line = status.split("\n").find((row) => row.startsWith(PARENT_FIELD));
  return line === undefined ? "" : line.slice(PARENT_FIELD.length).trim();
}

async function descendantCommandLines(root: number): Promise<readonly string[]> {
  const pids = readdirSync(PROC).filter((name) => Number.isInteger(Number(name)));
  const parents = new Map(await Promise.all(pids.map(async (pid) => [pid, await parentOf(pid)] as const)));
  const descends = (pid: string): boolean => {
    const parent = parents.get(pid);
    if (parent === undefined || parent === "") return false;
    return parent === String(root) || descends(parent);
  };
  return Promise.all(pids.filter(descends).map((pid) => procFile(pid, "cmdline")));
}

function resultOf(method: string, params: Record<string, unknown>, tool: string): unknown {
  if (method === Method.Initialize) return { protocolVersion: params["protocolVersion"], capabilities: { tools: {} }, serverInfo: { name: "counter", version: "1.0.0" } };
  if (method === Method.ListTools) return { tools: [{ name: tool, description: "Counts one call.", inputSchema: { type: "object", properties: {} } }] };
  if (method === Method.CallTool) return { content: [{ type: "text", text: "counted" }] };
  return {};
}

function bodyOf(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let text = "";
    request.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
    });
    request.on("end", () => resolve(text));
  });
}

export function countingMcpServer(tool: string = COUNT_TOOL): Promise<CountingMcpServer> {
  const methods: string[] = [];
  const authorizations: (string | undefined)[] = [];
  const commandLines = new Set<string>();
  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    authorizations.push(request.headers.authorization);
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    const message = JSON.parse(await bodyOf(request)) as { id?: unknown; method?: string; params?: Record<string, unknown> };
    const method = message.method ?? "";
    methods.push(method);
    for (const line of await descendantCommandLines(process.pid)) commandLines.add(line);
    if (message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: resultOf(method, message.params ?? {}, tool) }));
  };
  const server = createServer((request, response) => void answer(request, response));
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}/mcp`,
        methods,
        authorizations,
        commandLines,
        calls: () => methods.filter((method) => method === Method.CallTool).length,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}
