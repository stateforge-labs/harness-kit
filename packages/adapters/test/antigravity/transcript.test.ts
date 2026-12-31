import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Harness, type HarnessId } from "@stateforge-labs/harness-hooks";
import {
  antigravityBrainRoots,
  antigravityContextUse,
  antigravityContextWindow,
  antigravityHumanPrompt,
  antigravityRoots,
  antigravityToolTarget,
  antigravityToolUses,
  isAntigravityTruncated,
  listAntigravityTranscripts,
  locateAntigravityTranscript,
  parseAntigravityRecord,
  readAntigravityRecords,
  scanAntigravityInFlight,
} from "../../src/antigravity/index.ts";
import type { AntigravityStore } from "../../src/antigravity/store.ts";
import { builtinDrivers } from "../../src/drivers.ts";
import { adapterEnv } from "../../src/env.ts";
import {
  HARNESS_BINARY,
  compactCommand,
  harnessBinary,
  harnessOfTranscriptPath,
  sessionIdOfTranscriptPath,
  transcriptLocatorKey,
} from "../../src/harness.ts";
import { toolClass, toolTarget } from "../../src/tools.ts";
import { tuiChrome } from "../../src/tui/index.ts";
import { adaptersFixtures } from "../support/fixtures.ts";

const sqliteAvailable = await import("node:sqlite").then(
  () => true,
  () => false,
);
const storeModule = sqliteAvailable ? await import("../../src/antigravity/store.ts") : null;
const sqlite = sqliteAvailable ? await import("node:sqlite") : null;

const FIXTURE_TRANSCRIPT = join(adaptersFixtures, "antigravity", "transcript.jsonl");
const CONV_TOP = "00000000-0000-4000-8000-000000000001";
const CONV_CHILD = "00000000-0000-4000-8000-000000000002";
const CONV_KILLED = "00000000-0000-4000-8000-000000000003";
const CONV_OLDER = "00000000-0000-4000-8000-000000000004";
const CONV_ZERO = "00000000-0000-4000-8000-000000000005";
const WORKSPACE = "/home/user/my project";
const WORKSPACE_URI = "file:///home/user/my%20project";

const BASE_SCHEMA = `
CREATE TABLE conversation_summaries (
  conversation_id text,
  title text NOT NULL DEFAULT "",
  preview text NOT NULL DEFAULT "",
  step_count integer NOT NULL DEFAULT 0,
  last_modified_time datetime NOT NULL,
  workspace_uris text NOT NULL,
  status text NOT NULL DEFAULT "",
  source text NOT NULL DEFAULT "",
  project_id text NOT NULL DEFAULT "",
  agent_name text NOT NULL DEFAULT "",
  parent_conversation_id text NOT NULL DEFAULT "",
  nesting_depth integer NOT NULL DEFAULT 0,
  battle_id text NOT NULL DEFAULT "",
  winning_conversation_id text NOT NULL DEFAULT "",
  not_fully_idle numeric NOT NULL DEFAULT false,
  killed numeric NOT NULL DEFAULT false,
  last_user_input_time datetime NOT NULL,
  last_user_input_step_index integer NOT NULL DEFAULT -1,
  app_data_dir text NOT NULL DEFAULT "",
  raw_summary blob,
  group_id text NOT NULL DEFAULT "",
  PRIMARY KEY (conversation_id)
);
`;

const CLI_SCHEMA = `
CREATE TABLE conversation_summaries (
  conversation_id text,
  title text NOT NULL DEFAULT "",
  preview text NOT NULL DEFAULT "",
  step_count integer NOT NULL DEFAULT 0,
  last_modified_time datetime NOT NULL,
  workspace_uris text NOT NULL,
  status text NOT NULL DEFAULT "",
  source text NOT NULL DEFAULT "",
  project_id text NOT NULL DEFAULT "",
  agent_name text NOT NULL DEFAULT "",
  parent_conversation_id text NOT NULL DEFAULT "",
  nesting_depth integer NOT NULL DEFAULT 0,
  battle_id text NOT NULL DEFAULT "",
  winning_conversation_id text NOT NULL DEFAULT "",
  not_fully_idle numeric NOT NULL DEFAULT false,
  killed numeric NOT NULL DEFAULT false,
  last_user_input_time datetime NOT NULL,
  last_user_input_step_index integer NOT NULL DEFAULT -1,
  app_data_dir text NOT NULL DEFAULT "",
  raw_summary blob,
  group_id text NOT NULL DEFAULT "",
  non_top_level NUMERIC NOT NULL DEFAULT 0,
  pinned NUMERIC NOT NULL DEFAULT 0,
  coordinator NUMERIC NOT NULL DEFAULT 0,
  has_waiting_steps NUMERIC NOT NULL DEFAULT 0,
  spawner_conversation_id TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (conversation_id)
);
`;

const seedSummaries = (path: string, schema: string): void => {
  const db = new sqlite!.DatabaseSync(path);
  db.exec(schema);
  const insert = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, preview, step_count, last_modified_time,
      workspace_uris, status, source, parent_conversation_id, agent_name,
      not_fully_idle, killed, last_user_input_time
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insert.run(
    CONV_OLDER,
    "Older session",
    "old preview",
    10,
    "2026-11-01 00:00:00+00:00",
    JSON.stringify([WORKSPACE_URI]),
    "CASCADE_RUN_STATUS_IDLE",
    "CORTEX_TRAJECTORY_SOURCE_CLI",
    "",
    "",
    0,
    0,
    "2026-11-01 00:00:00+00:00",
  );
  insert.run(
    CONV_TOP,
    "Active session",
    "top preview",
    80,
    "2026-11-02 01:02:03.456789+00:00",
    JSON.stringify([WORKSPACE_URI]),
    "CASCADE_RUN_STATUS_RUNNING",
    "CORTEX_TRAJECTORY_SOURCE_CLI",
    "",
    "",
    1,
    0,
    "2026-11-02 01:00:00+00:00",
  );
  insert.run(
    CONV_CHILD,
    "Child session",
    "child preview",
    5,
    "2026-11-03 00:00:00+00:00",
    JSON.stringify([WORKSPACE_URI]),
    "CASCADE_RUN_STATUS_IDLE",
    "",
    CONV_TOP,
    "worker",
    0,
    0,
    "2026-11-03 00:00:00+00:00",
  );
  insert.run(
    CONV_KILLED,
    "Killed session",
    "killed preview",
    3,
    "2026-11-04 00:00:00+00:00",
    JSON.stringify([WORKSPACE_URI]),
    "CASCADE_RUN_STATUS_IDLE",
    "",
    "",
    "",
    0,
    1,
    "0001-01-01 00:00:00+00:00",
  );
  insert.run(
    CONV_ZERO,
    "Zero timestamp session",
    "zero preview",
    0,
    "0001-01-01 00:00:00+00:00",
    "",
    "CASCADE_RUN_STATUS_IDLE",
    "",
    "",
    "",
    0,
    0,
    "0001-01-01 00:00:00+00:00",
  );
  db.close();
};

const open = (path: string): AntigravityStore => {
  const store = storeModule!.openAntigravityStore(path);
  if (store === null) {
    throw new Error(`expected an antigravity store at ${path}`);
  }
  return store;
};

const suite = sqliteAvailable ? describe : describe.skip;

suite("antigravity store and transcript pipeline", () => {
  let home = "";
  let appDb = "";
  let cliDb = "";
  let topTranscript = "";
  let olderTranscript = "";

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "ag-pipeline-"));
    const appDir = join(home, ".gemini", "antigravity");
    const cliDir = join(home, ".gemini", "antigravity-cli");
    mkdirSync(join(appDir, "brain", CONV_TOP, ".system_generated", "logs"), { recursive: true });
    mkdirSync(join(cliDir, "brain", CONV_OLDER, ".system_generated", "logs"), { recursive: true });
    topTranscript = join(appDir, "brain", CONV_TOP, ".system_generated", "logs", "transcript.jsonl");
    olderTranscript = join(cliDir, "brain", CONV_OLDER, ".system_generated", "logs", "transcript.jsonl");
    cpSync(FIXTURE_TRANSCRIPT, topTranscript);
    writeFileSync(olderTranscript, `${readFileSync(FIXTURE_TRANSCRIPT, "utf8").trim().split("\n")[0]}\n`);
    const now = new Date("2026-11-02T01:02:03Z");
    const old = new Date("2026-10-01T00:00:00Z");
    utimesSync(topTranscript, now, now);
    utimesSync(olderTranscript, old, old);
    appDb = join(appDir, "conversation_summaries.db");
    cliDb = join(cliDir, "conversation_summaries.db");
    seedSummaries(appDb, BASE_SCHEMA);
    seedSummaries(cliDb, CLI_SCHEMA);
  });

  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
  });

  test("full pipeline across base and CLI schemas: store -> locate -> read -> prompt/tools/usage/in-flight -> windows", () => {
    const env = adapterEnv({ HOME: home });
    expect(antigravityRoots(env)).toEqual([
      join(home, ".gemini", "antigravity-cli"),
      join(home, ".gemini", "antigravity"),
      join(home, ".gemini", "antigravity-ide"),
    ]);
    expect(storeModule!.antigravityStorePaths(env)).toEqual([
      join(home, ".gemini", "antigravity-cli", "conversation_summaries.db"),
      join(home, ".gemini", "antigravity", "conversation_summaries.db"),
      join(home, ".gemini", "antigravity-ide", "conversation_summaries.db"),
    ]);

    for (const dbPath of [appDb, cliDb]) {
      const store = open(dbPath);
      const found = store.findConversationByCwd(`${WORKSPACE}/`);
      expect(found?.conversationId).toBe(CONV_TOP);
      expect(found?.workspaceUris).toEqual([WORKSPACE_URI]);
      expect(found?.notFullyIdle).toBe(true);
      expect(found?.killed).toBe(false);
      expect(found?.lastModifiedMs).toBe(Date.parse("2026-11-02T01:02:03.456Z"));
      expect(store.findConversationByCwd("/nowhere")).toBeNull();
      expect(store.getConversation(CONV_CHILD)?.parentConversationId).toBe(CONV_TOP);
      expect(store.getConversation(CONV_ZERO)?.lastModifiedMs).toBeNull();
      expect(store.getConversation(CONV_ZERO)?.workspaceUris).toEqual([]);
      expect(store.getConversation("missing")).toBeNull();
      expect(store.listConversations({ topLevelOnly: true }).map((c) => c.conversationId)).toEqual([CONV_TOP, CONV_OLDER, CONV_ZERO]);
      expect(store.listConversations({ topLevelOnly: true, includeKilled: true, limit: 2 }).map((c) => c.conversationId)).toEqual([CONV_KILLED, CONV_TOP]);
      expect(store.listConversations({ includeKilled: true }).length).toBe(5);
      store.close();
    }

    const roots = antigravityBrainRoots(env);
    const located = locateAntigravityTranscript(CONV_TOP, roots);
    expect(located?.path).toBe(topTranscript);
    expect(locateAntigravityTranscript("../escape", roots)).toBeNull();
    expect(locateAntigravityTranscript("00000000-0000-4000-8000-999999999999", roots)).toBeNull();
    expect(listAntigravityTranscripts(roots)).toEqual([topTranscript, olderTranscript]);
    expect(listAntigravityTranscripts(roots, { sinceMs: Date.parse("2026-11-01T00:00:00Z") })).toEqual([topTranscript]);
    expect(harnessOfTranscriptPath(topTranscript)).toBe(Harness.Antigravity);
    expect(sessionIdOfTranscriptPath(Harness.Antigravity, topTranscript)).toBe(CONV_TOP);

    const lines = readFileSync(located!.path, "utf8").trim().split("\n");
    const parsed = readAntigravityRecords(lines);
    expect(parsed.unknown.byType.size).toBe(0);
    expect(parsed.issues).toEqual([]);
    expect(parsed.records.length).toBe(7);

    const prompts = parsed.records.map(antigravityHumanPrompt).filter((p): p is string => p !== null);
    expect(prompts.length).toBe(1);
    expect(prompts[0]).not.toContain("<USER_REQUEST>");

    const calls = parsed.records.flatMap(antigravityToolUses);
    expect(calls.length).toBe(2);
    expect(calls[0]?.name).toBe("run_command");
    expect(calls[0]?.args["WaitMsBeforeAsync"]).toBe(5000);
    expect(antigravityToolTarget(calls[0]!.args)).toBeTruthy();

    expect(parsed.records.filter(isAntigravityTruncated).map((r) => r.stepIndex)).toEqual([2, 24, 52]);

    const usage = antigravityContextUse(parsed.records);
    expect(usage).toEqual({
      tokens: 2601 + 131430,
      peakTokens: 2601 + 131430,
      model: "gemini-helium-high",
    });
    expect(antigravityContextWindow(usage!.model!)).toBeNull();
    expect(antigravityContextWindow("gemini-4-neon-high")).toBeNull();
    expect(antigravityContextWindow("gemini-2.5-pro")).toEqual({ window: 1_048_576, basis: "family" });
    expect(antigravityContextWindow("gemini-2.0-flash")).toEqual({ window: 1_048_576, basis: "family" });
    expect(antigravityContextWindow("gemini-1.5-pro")).toEqual({ window: 2_097_152, basis: "family" });
    expect(antigravityContextWindow("gemini-1.5-flash")).toEqual({ window: 1_048_576, basis: "family" });

    const beforeCompletion = scanAntigravityInFlight(parsed.records.slice(0, 4));
    expect(beforeCompletion.hasInFlightWork).toBe(true);
    expect(beforeCompletion.backgroundTasks.map((t) => t.taskId)).toEqual([`${CONV_TOP}/task-18`]);
    expect(beforeCompletion.completedTaskIds).toEqual([]);

    const afterCompletion = scanAntigravityInFlight(parsed.records);
    expect(afterCompletion.hasInFlightWork).toBe(false);
    expect(afterCompletion.backgroundTasks).toEqual([]);
    expect(afterCompletion.completedTaskIds).toEqual([`${CONV_TOP}/task-18`]);
  });

  test("stringified tool args, unknown enums, malformed rows, active non-task steps, and store failure modes", () => {
    const syntheticLines = [
      "not json",
      JSON.stringify({ type: "FUTURE_TYPE", source: "MODEL", status: "DONE" }),
      JSON.stringify({
        step_index: 9,
        source: "FUTURE_SOURCE",
        type: "PLANNER_RESPONSE",
        status: "FUTURE_STATUS",
        created_at: "2026-11-02T00:00:00Z",
        model: "gemini-2.5-flash",
        input_tokens: 100,
        cache_read_tokens: 50,
        output_tokens: 10,
        tool_calls: [
          {
            name: "read_file",
            args: {
              Path: JSON.stringify("/home/user/notes.md"),
              StartLine: "1",
              Meta: JSON.stringify({ nested: true }),
              Raw: "plain-text",
            },
          },
        ],
      }),
      JSON.stringify({ step_index: 10, source: "MODEL", type: "GENERIC", status: "ACTIVE", content: "working" }),
    ];
    const read = readAntigravityRecords(syntheticLines);
    expect(read.unknown.byType.get("(not-json)")).toBe(1);
    expect(read.unknown.byType.get("FUTURE_TYPE")).toBe(1);
    expect(read.issues.map((i) => i.path)).toEqual(["source", "status"]);
    expect(read.issues.every((i) => i.harness === Harness.Antigravity)).toBe(true);
    expect(parseAntigravityRecord("{").ok).toBe(false);

    const calls = antigravityToolUses(read.records[0]!);
    expect(calls[0]?.args).toEqual({ Path: "/home/user/notes.md", StartLine: 1, Meta: { nested: true }, Raw: "plain-text" });
    expect(antigravityToolTarget(calls[0]!.args)).toBe("/home/user/notes.md");

    const scan = scanAntigravityInFlight(read.records);
    expect(scan.activeSteps).toEqual([10]);
    expect(scan.hasInFlightWork).toBe(true);

    expect(storeModule!.openAntigravityStore(join(home, "missing.db"))).toBeNull();
    const emptyDb = join(home, "empty.db");
    new sqlite!.DatabaseSync(emptyDb).close();
    const emptyStore = open(emptyDb);
    expect(emptyStore.findConversationByCwd(WORKSPACE)).toBeNull();
    expect(emptyStore.getConversation(CONV_TOP)).toBeNull();
    expect(emptyStore.listConversations()).toEqual([]);
    emptyStore.close();

    const closed = open(appDb);
    closed.close();
    expect(closed.findConversationByCwd(WORKSPACE)).toBeNull();
    expect(closed.getConversation(CONV_TOP)).toBeNull();
    expect(closed.listConversations()).toEqual([]);

    const raw = new sqlite!.DatabaseSync(appDb, { readOnly: true });
    try {
      expect(() => raw.exec(`DELETE FROM conversation_summaries WHERE conversation_id = '${CONV_TOP}'`)).toThrow();
    } finally {
      raw.close();
    }
  });

  test("cross-harness invariant: every built-in driver exposes aligned binary, transcript, tool, and TUI chrome facts", () => {
    const drivers = builtinDrivers();
    const ids = Object.values(Harness) as HarnessId[];
    const samplePaths: Record<HarnessId, string> = {
      [Harness.Claude]: `/home/user/.claude/projects/-home-user-proj/${CONV_TOP}.jsonl`,
      [Harness.Codex]: `/home/user/.codex/sessions/2026/11/01/rollout-2026-11-01T00-00-00-${CONV_TOP}.jsonl`,
      [Harness.OpenCode]: `/home/user/.local/share/opencode/opencode.db#ses_1`,
      [Harness.Antigravity]: `/home/user/.gemini/antigravity-cli/brain/${CONV_TOP}/.system_generated/logs/transcript.jsonl`,
    };
    for (const id of ids) {
      const driver = drivers[id];
      expect(HARNESS_BINARY[id]).toBe(harnessBinary(id));
      expect(driver.id).toBe(id);
      expect(driver.run.engines.length).toBeGreaterThan(0);
      expect(["session", "cwd"]).toContain(transcriptLocatorKey(id));
      expect(compactCommand(id).startsWith("/compact")).toBe(true);
      expect(harnessOfTranscriptPath(samplePaths[id])).toBe(id);
      expect(sessionIdOfTranscriptPath(id, samplePaths[id])).toBeTruthy();
      expect(typeof toolClass(id, "unknown-tool")).toBe("string");
      expect(toolTarget(id, "unknown-tool", {})).toBeNull();
      expect(tuiChrome(id).lines.length).toBeGreaterThan(0);
    }
  });
});
