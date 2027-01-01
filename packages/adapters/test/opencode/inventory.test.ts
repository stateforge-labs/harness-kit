import { expect, test } from "bun:test";
import { listAgents, listModels, listSessions } from "../../src/opencode/inventory.ts";

test("OpenCode inventory returns only identifiers and rejects partial output", () => {
  const models = "opencode/big-pickle\nopenrouter/vendor/model:free\n";
  expect(listModels(models)).toEqual(["opencode/big-pickle", "openrouter/vendor/model:free"]);
  expect(listModels(models + "warning")).toBeNull();
  expect(listSessions("")).toEqual([]);
  expect(listSessions('[{"id":"ses_123","title":"private","directory":"/private"}]')).toEqual(["ses_123"]);
  expect(listSessions('[{"id":"ses_123"},{}]')).toBeNull();
  const agents = 'build (primary)\n  [\n  {"permission":"read","action":"ask","pattern":"/private/*"}\n]\nexplore (subagent)\n  []\n';
  expect(listAgents(agents)).toEqual(["build", "explore"]);
  expect(listAgents(agents + "plan (primary)\n  [")).toBeNull();
});
