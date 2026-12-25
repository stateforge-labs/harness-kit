import { obj, parseJson, type Row } from "../../../../core/rows.ts";
import { ForeignRequest as Text, Part, RequestKind } from "../constants.ts";

const nameOf = (tool: unknown): string => {
  const name = obj(tool)["name"];
  return typeof name === "string" ? name : Text.Unnamed;
};

function toolNames(tools: unknown): readonly string[] {
  if (tools === undefined) {
    return [];
  }
  return Array.isArray(tools) ? tools.map(nameOf) : [Text.Unnamed];
}

const textOfBlock = (block: unknown): string | null => {
  const row = obj(block);
  const text = row["text"];
  return row["type"] === Part.Text && typeof text === "string" ? text : null;
};

function systemText(system: unknown): string | null {
  if (system === undefined || typeof system === "string") {
    return system ?? "";
  }
  if (!Array.isArray(system)) {
    return null;
  }
  const texts = system.map(textOfBlock);
  return texts.includes(null) ? null : texts.join("");
}

const sameNames = (names: readonly string[], wanted: ReadonlySet<string>): boolean => names.length === wanted.size && new Set(names).size === wanted.size && names.every((name) => wanted.has(name));

/** Why this request is not one of the run, or null. A primary request has our tools, a compaction none, and no other kind exists. */
export async function requestProblem(kind: string, request: Request, own: ReadonlySet<string>, instructions: string): Promise<string | null> {
  if (kind !== RequestKind.Primary && kind !== RequestKind.Compaction) {
    return `${Text.Kind} ${kind}`;
  }
  const body = parseJson(await request.clone().text());
  if (typeof body !== "object" || body === null) {
    return Text.Unreadable;
  }
  const row = body as Row;
  const names = toolNames(row["tools"]);
  if (!sameNames(names, kind === RequestKind.Primary ? own : new Set())) {
    return `${Text.Tools} ${names.join(", ")}`;
  }
  return systemText(row["system"]) === instructions ? null : Text.System;
}
