import { z } from "zod";
import { fail, ok, type Result } from "../../../core/result.ts";
import type { RunFailure } from "../../../core/failure.ts";
import { unavailable } from "./failures.ts";
import { McpClient, McpMessage } from "./parent-constants.ts";

const CALL_RESULT = z.looseObject({});

interface RequestOptions {
  readonly signal: AbortSignal;
  readonly timeout?: number;
}

export interface ListedPage {
  readonly tools: readonly { readonly name: string; readonly description?: string; readonly inputSchema: unknown }[];
  readonly nextCursor?: string;
}

/** One connected MCP server, as this engine uses the client of the protocol's own library. */
export interface McpConnection {
  list(cursor: string | undefined, signal: AbortSignal): Promise<ListedPage>;
  call(name: string, args: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<unknown>;
  close(): Promise<void>;
}

export type McpConnect = (url: string, headers: Readonly<Record<string, string>>, signal: AbortSignal) => Promise<McpConnection>;

interface ClientLike {
  connect(transport: unknown, options: RequestOptions): Promise<void>;
  listTools(params: { readonly cursor: string } | undefined, options: RequestOptions): Promise<ListedPage>;
  request(request: { readonly method: string; readonly params: Readonly<Record<string, unknown>> }, schema: typeof CALL_RESULT, options: RequestOptions): Promise<unknown>;
  close(): Promise<void>;
}

type ClientClass = new (info: typeof McpClient.Info) => ClientLike;
type TransportClass = new (url: URL, options: Readonly<Record<string, unknown>>) => unknown;

function withoutRedirects(url: string | URL, init?: RequestInit): Promise<Response> {
  return fetch(url, { ...init, redirect: "error" });
}

function connector(Client: ClientClass, Transport: TransportClass): McpConnect {
  return async (url, headers, signal) => {
    const client = new Client(McpClient.Info);
    const transport = new Transport(new URL(url), { requestInit: { headers }, fetch: withoutRedirects });
    await client.connect(transport, { signal });
    return {
      list: (cursor, stop) => client.listTools(cursor === undefined ? undefined : { cursor }, { signal: stop }),
      call: (name, args, stop) => client.request({ method: McpClient.CallMethod, params: { name, arguments: args } }, CALL_RESULT, { signal: stop, timeout: McpClient.CallTimeoutMs }),
      close: () => client.close(),
    };
  };
}

/** Loaded only when a run has a server. */
export function loadMcpClient(): Promise<Result<McpConnect, RunFailure>> {
  return Promise.all([import("@modelcontextprotocol/sdk/client/index.js"), import("@modelcontextprotocol/sdk/client/streamableHttp.js")]).then(
    ([client, transport]) => ok(connector(client.Client as unknown as ClientClass, transport.StreamableHTTPClientTransport as unknown as TransportClass)),
    () => fail(unavailable(McpMessage.NotInstalled)),
  );
}
