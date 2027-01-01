import { obj, parseJson, str } from "../core/rows.ts";

export function listModels(stdout: string): readonly string[] | null {
  const models = stdout.replace(/\r?\n$/, "").split(/\r?\n/);
  return models.every(id => /^\w[\w.-]*(?:\/\w[\w.@:+#-]*)+$/.test(id)) ? models : null;
}

export function listSessions(stdout: string): readonly string[] | null {
  if (stdout === "") return [];
  const rows = parseJson(stdout);
  if (!Array.isArray(rows)) return null;
  const ids: string[] = [];
  for (const row of rows) {
    const id = str(obj(row).id);
    if (!id || !/^ses_[\w-]+$/.test(id)) return null;
    ids.push(id);
  }
  return ids;
}

function isPermission(value: unknown): boolean {
  const { permission, pattern, action } = obj(value);
  return typeof permission === "string" && typeof pattern === "string" && (action === "allow" || action === "ask" || action === "deny");
}

export function listAgents(stdout: string): readonly string[] | null {
  const names: string[] = [];
  for (const block of stdout.split(/\r?\n(?=[\w.@:-]+ \()/)) {
    const header = /^([\w.@:-]+) \((?:primary|subagent|all)\)\r?\n/.exec(block);
    if (!header) return null;
    const rules = parseJson(block.slice(header[0].length));
    if (!Array.isArray(rules) || !rules.every(isPermission)) return null;
    names.push(header[1]!);
  }
  return names;
}
