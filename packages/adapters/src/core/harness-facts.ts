import type { LocatorKey, ToolClass } from "../constants.ts";
import type { Row } from "./rows.ts";

/** What the neutral helpers need to know about one harness: its program and its transcripts. */
export interface TranscriptFacts {
  readonly binary: string;
  readonly locatorKey: LocatorKey;
  readonly takesCompactGuidance: boolean;
  ownsPath(path: string): boolean;
  sessionIdOfPath(path: string): string | null;
}

/** How the neutral tool helpers read a tool of one harness. */
export interface ToolFacts {
  classOf(name: string): ToolClass;
  targetOf(input: Row): string | null;
}

/** The lines of a harness's terminal screen that are chrome and not content. */
export interface TuiChrome {
  readonly boxOnly: RegExp;
  readonly lines: readonly RegExp[];
}
