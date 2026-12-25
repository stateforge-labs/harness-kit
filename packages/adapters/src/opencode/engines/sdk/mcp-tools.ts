import { BEARER_SLOT, AgentMessage } from "../../../agent/constants.ts";
import type { AgentRunInput } from "../../../agent/engine.ts";
import { NO_RUN_TOOLS, serverPrefixOf, toolNameClash, type ServerPrefix } from "../../../agent/tool-names.ts";
import type { RunFailure } from "../../../core/failure.ts";
import { isStdioEndpoint, type McpEndpoint, type McpUrlEndpoint } from "../../../core/policy.ts";
import { fail, ok, type Result } from "../../../core/result.ts";
import { OPENCODE_TOOL_NAMING } from "../../tool-naming.ts";
import { cancelled } from "./failures.ts";
import { loadMcpClient, type ListedPage, type McpConnect, type McpConnection } from "./mcp-client.ts";
import { answerOfFailure, answerOfResult } from "./mcp-results.ts";
import { McpClient, McpMessage, RunField } from "./parent-constants.ts";
import type { ChildTool } from "./protocol.ts";
import type { OpenTools, RunToolHost } from "./tool-host.ts";

interface ServerTool {
  readonly tool: ChildTool;
  readonly original: string;
  readonly connection: McpConnection;
}

interface Server {
  readonly endpoint: McpUrlEndpoint;
  readonly prefix: ServerPrefix;
  readonly headers: Readonly<Record<string, string>>;
}

const invalid = (message: string): RunFailure => ({ kind: "invalid-config", message, field: RunField.Mcp });

const word = (name: string): string => OPENCODE_TOOL_NAMING.toolWord(name);

function serversOf(input: AgentRunInput): Result<readonly Server[], RunFailure> {
  const mcp: unknown = input.options.tools.mcp;
  if (!Array.isArray(mcp)) {
    return fail(invalid(AgentMessage.NeedsEndpointList));
  }
  const endpoints = mcp as readonly McpEndpoint[];
  const clash = toolNameClash(endpoints, OPENCODE_TOOL_NAMING);
  if (clash !== null) {
    return fail(invalid(clash));
  }
  const servers: Server[] = [];
  for (const [index, endpoint] of endpoints.entries()) {
    if (isStdioEndpoint(endpoint)) {
      return fail(invalid(McpMessage.HttpOnly));
    }
    const bearer = input.env[`${BEARER_SLOT}${index}`] ?? "";
    if (endpoint.bearer !== null && bearer === "") {
      return fail(invalid(McpMessage.BearerMissing));
    }
    const headers: Record<string, string> = endpoint.bearer === null ? {} : { [McpClient.Authorization]: `${McpClient.Bearer}${bearer}` };
    servers.push({ endpoint, prefix: serverPrefixOf(endpoint.name, OPENCODE_TOOL_NAMING), headers });
  }
  return ok(servers);
}

async function allPages(connection: McpConnection, signal: AbortSignal): Promise<ListedPage["tools"]> {
  const tools: ListedPage["tools"][number][] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await connection.list(cursor, signal);
    tools.push(...page.tools);
    cursor = page.nextCursor;
    if (cursor !== undefined && seen.has(cursor)) {
      throw new Error(McpMessage.RepeatedPage);
    }
    seen.add(cursor ?? "");
  } while (cursor !== undefined);
  return tools;
}

function allowedOf(server: Server, listed: ListedPage["tools"]): ListedPage["tools"] {
  const allow = new Set(server.endpoint.allow.map(word));
  return allow.size === 0 ? listed : listed.filter((tool) => allow.has(word(tool.name)));
}

async function toolsOfServer(connect: McpConnect, server: Server, signal: AbortSignal, opened: McpConnection[]): Promise<readonly ServerTool[]> {
  const connection = await connect(server.endpoint.url, server.headers, signal);
  opened.push(connection);
  const listed = allowedOf(server, await allPages(connection, signal));
  return listed.map((tool) => {
    const name = `${server.prefix.prefix}${word(tool.name)}`;
    return { tool: { name, description: tool.description ?? "", inputSchema: tool.inputSchema as ChildTool["inputSchema"] }, original: tool.name, connection };
  });
}

function namesRefused(tools: readonly ServerTool[]): string | null {
  const names = tools.map(({ tool }) => tool.name);
  const long = names.find((name) => name.length > McpClient.NameLimit);
  if (long !== undefined) {
    return `${McpMessage.NameTooLong} ${McpClient.NameLimit} characters: ${long}`;
  }
  return new Set(names).size < names.length ? AgentMessage.ServerClash : null;
}

function closeAll(connections: readonly McpConnection[]): Promise<void> {
  const closed = connections.map((connection) => connection.close().then(undefined, () => undefined));
  return Promise.all(closed).then(() => undefined);
}

function hostOf(input: AgentRunInput, servers: readonly Server[], tools: readonly ServerTool[], opened: readonly McpConnection[]): RunToolHost {
  const byName = new Map(tools.map((tool) => [tool.tool.name, tool]));
  const limit = input.start.limits?.mcpOutputTokens;
  return {
    tools: tools.map(({ tool }) => tool),
    runTools: { ...NO_RUN_TOOLS, servers: servers.map((server) => server.prefix) },
    call(name, args, signal) {
      const found = byName.get(name);
      if (found === undefined || typeof args !== "object" || args === null || Array.isArray(args)) {
        return Promise.resolve(answerOfFailure(McpMessage.BadCall, limit));
      }
      return found.connection.call(found.original, args as Readonly<Record<string, unknown>>, signal).then(
        (result) => answerOfResult(result, limit),
        (error: unknown) => answerOfFailure(`${McpMessage.CallFailed}: ${input.redact(textOf(error))}`, limit),
      );
    },
    close: () => closeAll(opened),
  };
}

const textOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Connects every server of the run and lists its tools, before any model call. */
export const openMcpTools: OpenTools = async (input, signal) => {
  const servers = serversOf(input);
  if (!servers.ok) {
    return fail(servers.failure);
  }
  if (servers.value.length === 0) {
    return ok(hostOf(input, [], [], []));
  }
  const connect = await loadMcpClient();
  if (!connect.ok) {
    return fail(connect.failure);
  }
  const opened: McpConnection[] = [];
  const tools: ServerTool[] = [];
  for (const server of servers.value) {
    const listed = await toolsOfServer(connect.value, server, signal, opened).then(
      (found) => ok(found),
      (error: unknown) => fail<RunFailure>({ kind: "tool-server-failed", message: `${McpMessage.ServerFailed}: ${input.redact(textOf(error))}`, server: server.endpoint.name }),
    );
    if (!listed.ok) {
      await closeAll(opened);
      return fail(signal.aborted ? cancelled() : listed.failure);
    }
    tools.push(...listed.value);
  }
  const refused = namesRefused(tools);
  if (refused !== null) {
    await closeAll(opened);
    return fail(invalid(refused));
  }
  return ok(hostOf(input, servers.value, tools, opened));
};
