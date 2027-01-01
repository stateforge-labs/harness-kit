import { ToolClass, type LocatorKey } from "../constants.ts";
import type { Row } from "./rows.ts";

/** What the neutral helpers need to know about one harness: its program and its transcripts. */
export interface TranscriptFacts {
  readonly binary: string;
  readonly locatorKey: LocatorKey;
  readonly takesCompactGuidance: boolean;
  ownsPath(path: string): boolean;
  sessionIdOfPath(path: string): string | null;
}

const COMMON_CLASSES = {
  run_command: ToolClass.Shell,
  read_file: ToolClass.Read,
  search_files: ToolClass.Read,
  list_files: ToolClass.Read,
  edit_file: ToolClass.Edit,
  write_file: ToolClass.Edit,
  apply_patch: ToolClass.Edit,
  web_search: ToolClass.Web,
  web_fetch: ToolClass.Web,
  spawn_agent: ToolClass.Agent,
} as const;

export type CommonToolName = keyof typeof COMMON_CLASSES;

/** How the neutral tool helpers read a tool of one harness. */
export interface ToolFacts {
  nameOf(name: string): CommonToolName | null;
  classOf(name: string): ToolClass;
  targetOf(input: Row): string | null;
}

/** Resolve exact native names, preserving any explicit class from the original classifier. */
export function toolNames(entries: readonly [native: string, common: CommonToolName | null, kind?: ToolClass][]): Pick<ToolFacts, "nameOf" | "classOf"> {
  const tools = new Map<string, { common: CommonToolName | null; kind: ToolClass }>();
  for (const [native, common, kind] of entries) {
    tools.set(native, { common, kind: kind ?? (common === null ? ToolClass.Other : COMMON_CLASSES[common]) });
  }
  return {
    nameOf: (name) => tools.get(name)?.common ?? null,
    classOf: (name) => tools.get(name)?.kind ?? ToolClass.Other,
  };
}

/** The lines of a harness's terminal screen that are chrome and not content. */
export interface TuiChrome {
  readonly boxOnly: RegExp;
  readonly lines: readonly RegExp[];
}
