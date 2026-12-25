import type { AgentDirs } from "../../../agent/types.ts";
import { TOOL_NAME_CHARS } from "./constants.ts";
import { PlaceMark } from "./stored-constants.ts";

type Rewrite = (text: string) => string;

const inName = (char: string | undefined): boolean => char !== undefined && char !== "" && TOOL_NAME_CHARS.includes(char);

function endsName(after: string): boolean {
  const dotted = after[0] === "." && inName(after[1]);
  return !inName(after[0]) && !dotted;
}

function marked(text: string, dir: string, mark: string): string {
  const [first = "", ...rest] = text.split(dir);
  return rest.reduce((out, after) => `${out}${endsName(after) ? mark : dir}${after}`, first);
}

export interface Places {
  away(text: string): string;
  back(text: string): string;
}

export function placesOf(dirs: AgentDirs): Places {
  const named = (Object.keys(PlaceMark) as (keyof typeof PlaceMark)[]).map((name) => ({ dir: dirs[name], mark: PlaceMark[name] }));
  const longestFirst = named.filter(({ dir }) => dir.length > 1).sort((a, b) => b.dir.length - a.dir.length);
  return {
    away: (text) => longestFirst.reduce((out, { dir, mark }) => marked(out, dir, mark), text),
    back: (text) => named.reduce((out, { dir, mark }) => out.split(mark).join(dir), text),
  };
}

/** The same value with every text in it rewritten, keys included. */
export function rewritten(value: unknown, rewrite: Rewrite): unknown {
  if (typeof value === "string") {
    return rewrite(value);
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown) => rewritten(item, rewrite));
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [rewrite(key), rewritten(child, rewrite)]));
}
