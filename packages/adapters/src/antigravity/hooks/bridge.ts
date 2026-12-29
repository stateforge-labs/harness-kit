import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import {
  adapters,
  AntigravityHook,
  encodeAntigravityOutput,
  handle,
  Harness,
  type Handled,
  type HarnessAdapter,
} from "@stateforge-labs/harness-hooks";
import { HOOK_BROKEN } from "../../agent/constants.ts";
import { BROKEN_DENY } from "../../agent/hook-verdict.ts";
import { observe, observeBroken, observeStopCheck, type HookObserver } from "../../agent/hook-observer.ts";
import type { HookTarget } from "../../agent/types.ts";
import { ToolSetting, type ToolPolicy } from "../../core/policy.ts";
import { obj, parseRow, str } from "../../core/rows.ts";
import { antigravityConfigDir } from "../config.ts";
import { AntigravityFile, AntigravityFinishingTool, AntigravityMessage, AntigravityRefusal } from "../constants.ts";
import { extractAntigravityMcpCall } from "../mcp-call.ts";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const SCRIPT_MODE = 0o700;
const TOKEN_HEADER = "x-agy-hook-token";
const TOKEN_FILE = "hook.token";
const HOOK_TIMEOUT_S = 10;

export interface ConfinementDenial {
  readonly id: string;
  readonly tool: string;
  readonly server?: string;
  readonly source: "permission" | "unknown-tool";
  readonly reason: string;
  readonly text: string;
}

export function evaluateAntigravityConfinement(
  tools: ToolPolicy,
  toolName: string,
  toolArgs: unknown,
  callId: string,
  allowFinishingTool = false,
): ConfinementDenial | null {
  if (allowFinishingTool && toolName === AntigravityFinishingTool) {
    return null;
  }
  const mcp = extractAntigravityMcpCall(toolName, toolArgs);
  if (mcp !== null) {
    if (tools.mcp === ToolSetting.HarnessDefault) {
      return null;
    }
    if (tools.mcp.length === 0) {
      return {
        id: callId,
        tool: mcp.tool,
        server: mcp.server,
        source: "permission",
        reason: AntigravityRefusal.McpOff,
        text: AntigravityMessage.McpOff,
      };
    }
    const endpoint = tools.mcp.find((candidate) => candidate.name === mcp.server);
    if (endpoint === undefined) {
      return {
        id: callId,
        tool: mcp.tool,
        server: mcp.server,
        source: "unknown-tool",
        reason: AntigravityRefusal.UnknownTool,
        text: AntigravityMessage.UnknownServer,
      };
    }
    if (endpoint.allow.length > 0 && !endpoint.allow.includes(mcp.tool)) {
      return {
        id: callId,
        tool: mcp.tool,
        server: mcp.server,
        source: "unknown-tool",
        reason: AntigravityRefusal.NotAllowed,
        text: AntigravityMessage.UnknownTool,
      };
    }
    return null;
  }
  if (toolName === "call_mcp_tool") {
    if (tools.mcp === ToolSetting.HarnessDefault) {
      return null;
    }
    return {
      id: callId,
      tool: toolName,
      source: tools.mcp.length === 0 ? "permission" : "unknown-tool",
      reason: tools.mcp.length === 0 ? AntigravityRefusal.McpOff : AntigravityRefusal.UnknownTool,
      text: tools.mcp.length === 0 ? AntigravityMessage.McpOff : AntigravityMessage.UnknownTool,
    };
  }
  if (tools.builtins === ToolSetting.Off) {
    return {
      id: callId,
      tool: toolName,
      source: "permission",
      reason: AntigravityRefusal.BuiltinsOff,
      text: AntigravityMessage.BuiltinsOff,
    };
  }
  return null;
}

function adaptMcpToolPayload(base: HarnessAdapter): HarnessAdapter {
  return {
    ...base,
    decode(raw) {
      const decoded = base.decode(raw);
      const tool = decoded.event?.tool;
      if (!decoded.event || !tool) {
        return decoded;
      }
      const mcp = extractAntigravityMcpCall(tool.name, tool.input);
      if (mcp === null) {
        return decoded;
      }
      return {
        ...decoded,
        event: {
          ...decoded.event,
          tool: { name: mcp.tool, server: mcp.server, callId: tool.callId, input: mcp.args },
        },
      };
    },
    common(raw) {
      const common = base.common(raw);
      const tc = obj(raw["toolCall"]);
      const rawName = str(tc["name"]);
      if (rawName === null) {
        return common;
      }
      const mcp = extractAntigravityMcpCall(rawName, tc["args"]);
      return mcp === null ? common : { ...common, tool_name: mcp.tool };
    },
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    req.on("error", () => resolve(""));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function matchesToken(given: string | undefined, expected: Buffer): boolean {
  if (typeof given !== "string") {
    return false;
  }
  const actual = Buffer.from(given, "utf8");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function eventOfRequest(req: IncomingMessage): string {
  const raw = req.url ?? "/";
  const queryIndex = raw.indexOf("?");
  if (queryIndex < 0) {
    return "";
  }
  return new URLSearchParams(raw.slice(queryIndex + 1)).get("event") ?? "";
}

function writeJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(payload)),
    connection: "close",
  });
  res.end(payload);
}

function hookScriptBody(port: number, tokenFile: string): string {
  const escapedTokenFile = tokenFile.replaceAll("'", "'\\''");
  return [
    "#!/bin/sh",
    'ev="$1"',
    `tokfile='${escapedTokenFile}'`,
    `out=$(curl -fsS --max-time 8 -X POST -H "content-type: application/json" -H "@$tokfile" --data-binary @- "http://127.0.0.1:${port}/?event=$ev" 2>/dev/null)`,
    'if [ $? -ne 0 ] || [ -z "$out" ]; then',
    '  if [ "$ev" = "PreToolUse" ]; then',
    `    printf '{"decision":"deny","reason":"${HOOK_BROKEN}"}\\n'`,
    "  else",
    "    printf '{}\\n'",
    "  fi",
    "  exit 0",
    "fi",
    'printf "%s\\n" "$out"',
    "",
  ].join("\n");
}

function hooksJsonBody(scriptPath: string): string {
  const escaped = scriptPath.replaceAll("'", "'\\''");
  const cmd = (event: string) => ({ type: "command", command: `'${escaped}' ${event}`, timeout: HOOK_TIMEOUT_S });
  return `${JSON.stringify({
    "harness-adapters": {
      [AntigravityHook.SessionStart]: [cmd(AntigravityHook.SessionStart)],
      [AntigravityHook.PreInvocation]: [cmd(AntigravityHook.PreInvocation)],
      [AntigravityHook.PostInvocation]: [cmd(AntigravityHook.PostInvocation)],
      [AntigravityHook.PreToolUse]: [{ matcher: "*", hooks: [cmd(AntigravityHook.PreToolUse)] }],
      [AntigravityHook.PostToolUse]: [{ matcher: "*", hooks: [cmd(AntigravityHook.PostToolUse)] }],
      [AntigravityHook.Stop]: [cmd(AntigravityHook.Stop)],
    },
  }, null, 2)}\n`;
}

export interface AntigravityHookBridgeOptions {
  readonly homeDir: string;
  readonly tools: ToolPolicy;
  readonly allowFinishingTool?: boolean;
  readonly target?: HookTarget | undefined;
  readonly observer: HookObserver;
  readonly onConfinementRefused?: (denial: ConfinementDenial) => void;
  readonly registry?: ReadonlyMap<string, HarnessAdapter>;
}

export interface AntigravityHookBridge {
  readonly port: number;
  readonly hooksPath: string;
  brokenStop(): boolean;
  close(): Promise<void>;
}

const GATE_EVENTS: ReadonlySet<string> = new Set([AntigravityHook.PreToolUse]);

export async function startAntigravityHookBridge(options: AntigravityHookBridgeOptions): Promise<AntigravityHookBridge> {
  const registry = options.registry ?? adapters;
  const baseAdapter = registry.get(Harness.Antigravity);
  const adapted = baseAdapter ? adaptMcpToolPayload(baseAdapter) : undefined;
  const token = randomBytes(24).toString("hex");
  const expectedToken = Buffer.from(token, "utf8");
  let stopBroken = false;

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const header = req.headers[TOKEN_HEADER];
    const given = Array.isArray(header) ? header[0] : header;
    if (!matchesToken(given, expectedToken)) {
      writeJson(res, 403, {});
      return;
    }
    const event = eventOfRequest(req);
    const text = await readBody(req);
    const payload = parseRow(text);
    if (payload === null) {
      writeJson(res, 200, event === AntigravityHook.PreToolUse ? encodeAntigravityOutput({ deny: { reason: HOOK_BROKEN } }, event) : {});
      return;
    }
    if (event === AntigravityHook.PreToolUse || event === AntigravityHook.PostToolUse) {
      const tc = obj(payload["toolCall"]);
      const toolName = str(tc["name"]) ?? "";
      if (options.allowFinishingTool && toolName === AntigravityFinishingTool) {
        writeJson(res, 200, {});
        return;
      }
      if (event === AntigravityHook.PreToolUse) {
        const callId = str(tc["id"]) ?? "";
        const denial = evaluateAntigravityConfinement(options.tools, toolName, tc["args"], callId, options.allowFinishingTool === true);
        if (denial !== null) {
          options.onConfinementRefused?.(denial);
          writeJson(res, 200, encodeAntigravityOutput({ deny: { reason: denial.text } }, AntigravityHook.PreToolUse));
          return;
        }
      }
    }
    if (options.target === undefined || adapted === undefined) {
      writeJson(res, 200, {});
      return;
    }
    const tc = obj(payload["toolCall"]);
    const toolUseId = str(tc["id"]) ?? undefined;
    if (event === AntigravityHook.Stop) {
      await observeStopCheck(true, options.observer);
    }
    const handled: Handled = await handle(adapted, payload, options.target.pipeline, { strict: { deny: BROKEN_DENY } });
    if (event === AntigravityHook.Stop) {
      const broken = handled.unanswered !== null;
      if (broken) {
        stopBroken = true;
      }
      await observeStopCheck(broken, options.observer);
      writeJson(res, 200, broken ? {} : (handled.body as Record<string, unknown>));
      return;
    }
    if (handled.unanswered !== null && GATE_EVENTS.has(event)) {
      await observeBroken(handled, toolUseId, options.observer);
      writeJson(res, 200, encodeAntigravityOutput({ deny: { reason: HOOK_BROKEN } }, event));
      return;
    }
    await observe(handled, toolUseId, options.observer);
    writeJson(res, 200, (handled.body as Record<string, unknown>) ?? {});
  };

  const server: Server = createServer((req, res) => {
    void handleRequest(req, res).then(undefined, () => {
      if (res.headersSent) {
        return;
      }
      const event = eventOfRequest(req);
      if (event === AntigravityHook.PreToolUse) {
        writeJson(res, 200, encodeAntigravityOutput({ deny: { reason: HOOK_BROKEN } }, AntigravityHook.PreToolUse));
        return;
      }
      if (event === AntigravityHook.Stop) {
        stopBroken = true;
      }
      writeJson(res, 200, {});
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;

  const configDir = antigravityConfigDir(options.homeDir);
  const hooksPath = join(configDir, AntigravityFile.Hooks);
  const scriptPath = join(configDir, AntigravityFile.HookScript);
  const tokenPath = join(configDir, TOKEN_FILE);
  await mkdir(configDir, { recursive: true, mode: DIR_MODE });
  await writeFile(tokenPath, `${TOKEN_HEADER}: ${token}\n`, { encoding: "utf8", mode: FILE_MODE });
  await chmod(tokenPath, FILE_MODE);
  await writeFile(scriptPath, hookScriptBody(port, tokenPath), { encoding: "utf8", mode: SCRIPT_MODE });
  await chmod(scriptPath, SCRIPT_MODE);
  await writeFile(hooksPath, hooksJsonBody(scriptPath), { encoding: "utf8", mode: FILE_MODE });
  await chmod(hooksPath, FILE_MODE);

  const close = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    await Promise.all([
      rm(hooksPath, { force: true }),
      rm(scriptPath, { force: true }),
      rm(tokenPath, { force: true }),
    ]);
  };

  return {
    port,
    hooksPath,
    brokenStop: () => stopBroken,
    close,
  };
}
