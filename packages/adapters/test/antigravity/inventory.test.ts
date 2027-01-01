import { expect, test } from "bun:test";
import { createRuntime } from "../../src/runtime/index.ts";
import { listAgents, listModels, listSessions } from "../../src/antigravity/inventory.ts";

test("Antigravity projects only identifiers from recognized inventory rows", async () => {
  const models = "gemini-3.1-pro-high\tGemini (High)\nprovider/model\tDisplay name\n";
  expect(listModels(models)).toEqual(["gemini-3.1-pro-high", "provider/model"]);
  expect(listModels(models + "Fetching available models...\n")).toBeNull();
  expect(listModels("")).toBeNull();
  expect(listAgents("My-stub\ntest_agent\n")).toEqual(["My-stub", "test_agent"]);
  expect(listAgents("")).toEqual([]);
  expect(listAgents("alpha\n/path/to/agent\n")).toBeNull();
  expect(listAgents("Please sign in\n")).toBeNull();

  const id = "12345678-abcd-4abc-8def-123456789abc";
  const table = "Saved conversations: 2 (total 960.0 KB)\n\nID  SIZE  MODIFIED  STATUS  TITLE\n"
    + id + "  480.0 KB  2027-01-01 10:56  idle    Private title…\n";
  const limited = table + "\nShowing 1 of 2 conversations (use --limit 0 to show all).\n";
  expect(listSessions(limited, 1)).toEqual([id]);
  await using runtime = createRuntime({ source: {} });
  const query = (stdout: string) => runtime.harness("antigravity")!.query({ action: "listSessions", limit: 1 }, async () => ({ code: 0, stdout }));
  expect(await query(limited)).toEqual({ ok: false, failure: { kind: "unrecognized-output" } });
  const both = table + "22345678-abcd-4abc-8def-123456789abc  480.0 KB  2027-01-01 10:57  idle    More…\n";
  expect(await query(both)).toMatchObject({ value: { ids: [id], nextOffset: 1 } });
  expect(await query(table.replace("2 (total", "1 (total"))).toMatchObject({ value: { ids: [id], nextOffset: null } });
  expect(listSessions(table.replace("2 (total", "1 (total"))).toEqual([id]);
  expect(listSessions(table)).toBeNull();
  expect(listSessions(limited.replace(id, "invalid"))).toBeNull();
  expect(listSessions("No saved conversations found.\n")).toEqual([]);
});
