// The argument lists of the command line engine in a real Claude Code program: a tool left off the allow list stays uncalled even when
// the user's own settings allow the whole server. The model is a local stand-in and the tool server is a local process.
import { describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { claudePolicy } from "../../../src/claude/policy.ts";
import { resolveTools, TOOLS_OFF, type McpStdioEndpoint } from "../../../src/core/policy.ts";
import { messagesTextStream, messagesToolUseStream } from "../../../src/testing/index.ts";
import { PROGRAM } from "./program.ts";
import { recordingMessagesApi } from "./recording-messages-api.ts";

const SERVER_SCRIPT = fileURLToPath(new URL("./stdio-mcp-server.js", import.meta.url));
const SERVER_NAME = "my.probe";
const SERVER_WORD = "mcp__my_probe";
const LISTED = ["read", "write.all"];
const WRITE_CALL = `${SERVER_WORD}__write_all`;
const READ_CALL = `${SERVER_WORD}__read`;
const PROGRAM_TIMEOUT_MS = 40_000;

/** One headless run with the library's policy arguments, in which the model calls `tool` once; the answer is what reached the server. */
async function serverCalls(tool: string): Promise<readonly string[]> {
  const root = await mkdtemp(join(tmpdir(), "deny-list-"));
  const dirs = { cwd: join(root, "cwd"), home: join(root, "home"), configDir: join(root, "config"), tmpDir: join(root, "tmp") };
  for (const dir of Object.values(dirs)) await mkdir(dir);
  await writeFile(join(dirs.configDir, "settings.json"), JSON.stringify({ permissions: { allow: [SERVER_WORD] } }));
  const log = join(root, "calls");
  const endpoint: McpStdioEndpoint = { kind: "stdio", name: SERVER_NAME, command: process.execPath, args: [SERVER_SCRIPT, log, LISTED.join("|")], env: {}, allow: ["read"], listed: LISTED };
  const policy = claudePolicy({ tools: resolveTools({ ...TOOLS_OFF, mcp: [endpoint], settings: "harness-default" }, undefined), credentialMode: "api-key" });
  if (!policy.ok) throw new Error(policy.failure.message);
  const api = await recordingMessagesApi([messagesToolUseStream(tool, {}), messagesTextStream("done")]);
  const env = { PATH: "/usr/bin:/bin", HOME: dirs.home, CLAUDE_CONFIG_DIR: dirs.configDir, TMPDIR: dirs.tmpDir, ANTHROPIC_API_KEY: `sk-ant-${randomUUID()}`, ANTHROPIC_BASE_URL: api.baseUrl, DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ENABLE_TOOL_SEARCH: "false" };
  const args = ["-p", ...policy.value.args, "--output-format", "stream-json", "--verbose", "--max-turns", "4"];
  await new Promise<void>((resolve) => {
    const child = execFile(PROGRAM!, args, { cwd: dirs.cwd, env, timeout: PROGRAM_TIMEOUT_MS }, () => resolve());
    child.stdin?.end("go");
  });
  const calls = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
  await api.close();
  await rm(root, { recursive: true, force: true });
  return calls;
}

describe("the deny list in a real Claude Code program, which the SDK brings or AGENT_TEST_CLAUDE_BINARY names", () => {
  test.skipIf(PROGRAM === null)("the user's settings allow the server and the listed tool is called", async () => {
    expect(await serverCalls(READ_CALL)).toEqual(["read"]);
  });

  test.skipIf(PROGRAM === null)("a tool off the allow list is not called, whatever the user's settings allow", async () => {
    expect(await serverCalls(WRITE_CALL)).toEqual([]);
  });
});
