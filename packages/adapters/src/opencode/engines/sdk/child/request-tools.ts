import { obj, parseJson } from "../../../../core/rows.ts";

const UNREADABLE = "(unreadable)";

function nameOf(tool: unknown): string {
  const name = obj(tool)["name"];
  return typeof name === "string" ? name : UNREADABLE;
}

/** The names in the outgoing request that are not ours. A request that cannot be read counts as foreign. */
export async function foreignToolNames(request: Request, own: ReadonlySet<string>): Promise<readonly string[]> {
  const body = parseJson(await request.clone().text());
  if (typeof body !== "object" || body === null) {
    return [UNREADABLE];
  }
  const tools = obj(body)["tools"];
  if (tools === undefined) {
    return [];
  }
  return Array.isArray(tools) ? tools.map(nameOf).filter((name) => !own.has(name)) : [UNREADABLE];
}
