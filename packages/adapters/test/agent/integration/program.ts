// The real Claude Code program of the tests: AGENT_TEST_CLAUDE_BINARY, or the one the SDK brings as an optional package.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const PROGRAM_VARIABLE = "AGENT_TEST_CLAUDE_BINARY";

function bundledProgram(): string | null {
  const sdk = dirname(createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"));
  const names = [`claude-agent-sdk-${process.platform}-${process.arch}`, `claude-agent-sdk-${process.platform}-${process.arch}-musl`];
  return names.map((name) => join(sdk, "..", name, "claude")).find((path) => existsSync(path)) ?? null;
}

export const PROGRAM = process.env[PROGRAM_VARIABLE] ?? bundledProgram();
