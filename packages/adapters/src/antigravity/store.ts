import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Dir } from "../constants.ts";
import { arr, num, parseJson, str, type Row } from "../core/rows.ts";
import { adapterEnv, type AdapterEnv } from "../env.ts";
import {
  AntigravityDir,
  AntigravityFile,
  AntigravityStoreField,
  AntigravityStoreSql,
  AntigravityTag,
} from "./constants.ts";

export interface AntigravityConversation {
  readonly conversationId: string;
  readonly title: string;
  readonly preview: string;
  readonly stepCount: number;
  readonly lastModifiedTime: string;
  readonly lastModifiedMs: number | null;
  readonly workspaceUris: readonly string[];
  readonly status: string;
  readonly source: string;
  readonly parentConversationId: string | null;
  readonly agentName: string | null;
  readonly notFullyIdle: boolean;
  readonly killed: boolean;
}

export interface AntigravityListOptions {
  readonly topLevelOnly?: boolean;
  readonly includeKilled?: boolean;
  readonly limit?: number;
}

export interface AntigravityStore {
  findConversationByCwd(cwd: string): AntigravityConversation | null;
  getConversation(id: string): AntigravityConversation | null;
  listConversations(opts?: AntigravityListOptions): readonly AntigravityConversation[];
  close(): void;
}

type Param = string | number;

export function antigravityStorePaths(env: AdapterEnv = adapterEnv()): readonly string[] {
  return [
    join(env.home, Dir.Gemini, AntigravityDir.Cli, AntigravityFile.ConversationSummariesDb),
    join(env.home, Dir.Gemini, AntigravityDir.App, AntigravityFile.ConversationSummariesDb),
    join(env.home, Dir.Gemini, AntigravityDir.Ide, AntigravityFile.ConversationSummariesDb),
  ];
}

export function openAntigravityStore(path: string): AntigravityStore | null {
  try {
    return storeOver(new DatabaseSync(path, { readOnly: true }));
  } catch {
    return null;
  }
}

function guard<T>(fallback: T, read: () => T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

function asBool(value: unknown): boolean {
  return value === true || value === 1 || value === "1";
}

function nonEmpty(value: unknown): string | null {
  const s = str(value);
  return s === null || s === "" ? null : s;
}

function parseTimestamp(value: string): number | null {
  if (value === "") {
    return null;
  }
  const normalized = value.includes("T") ? value : value.replace(" ", "T");
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) || ms <= 0 ? null : ms;
}

function parseWorkspaceUris(raw: unknown): readonly string[] {
  const text = str(raw);
  if (text === null || text.trim() === "") {
    return [];
  }
  const parsed = parseJson(text);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((item): item is string => typeof item === "string");
}

function normalizePath(path: string): string {
  if (path.length <= 1) {
    return path;
  }
  return path.replace(/\/+$/, "") || "/";
}

function uriMatchesCwd(uri: string, target: string): boolean {
  if (!uri.startsWith(AntigravityTag.FileUriPrefix)) {
    return false;
  }
  const decoded = guard(null, () => fileURLToPath(uri));
  return decoded !== null && normalizePath(decoded) === target;
}

function conversationOf(row: Row): AntigravityConversation | null {
  const conversationId = nonEmpty(row[AntigravityStoreField.ConversationId]);
  if (conversationId === null) {
    return null;
  }
  const lastModifiedTime = str(row[AntigravityStoreField.LastModifiedTime]) ?? "";
  return {
    conversationId,
    title: str(row[AntigravityStoreField.Title]) ?? "",
    preview: str(row[AntigravityStoreField.Preview]) ?? "",
    stepCount: num(row[AntigravityStoreField.StepCount]) ?? 0,
    lastModifiedTime,
    lastModifiedMs: parseTimestamp(lastModifiedTime),
    workspaceUris: parseWorkspaceUris(row[AntigravityStoreField.WorkspaceUris]),
    status: str(row[AntigravityStoreField.Status]) ?? "",
    source: str(row[AntigravityStoreField.Source]) ?? "",
    parentConversationId: nonEmpty(row[AntigravityStoreField.ParentConversationId]),
    agentName: nonEmpty(row[AntigravityStoreField.AgentName]),
    notFullyIdle: asBool(row[AntigravityStoreField.NotFullyIdle]),
    killed: asBool(row[AntigravityStoreField.Killed]),
  };
}

function conversationsOf(rows: readonly Row[]): AntigravityConversation[] {
  return rows.flatMap((row) => {
    const conv = conversationOf(row);
    return conv === null ? [] : [conv];
  });
}

function listSql(opts: AntigravityListOptions): string {
  const topLevelOnly = opts.topLevelOnly ?? false;
  const includeKilled = opts.includeKilled ?? false;
  if (topLevelOnly && !includeKilled) {
    return AntigravityStoreSql.ListTopLevelLive;
  }
  if (topLevelOnly) {
    return AntigravityStoreSql.ListTopLevel;
  }
  if (!includeKilled) {
    return AntigravityStoreSql.ListLive;
  }
  return AntigravityStoreSql.ListAll;
}

function storeOver(db: DatabaseSync): AntigravityStore {
  const rows = (sql: string, ...params: Param[]): readonly Row[] => arr(db.prepare(sql).all(...params));
  const listConversations = (opts: AntigravityListOptions = {}): readonly AntigravityConversation[] => {
    const items = guard([], () => conversationsOf(rows(listSql(opts))));
    if (opts.limit === undefined) {
      return items;
    }
    return opts.limit <= 0 ? [] : items.slice(0, opts.limit);
  };
  return {
    findConversationByCwd: (cwd) => {
      const target = normalizePath(cwd);
      return (
        listConversations({ topLevelOnly: true, includeKilled: false }).find((conv) =>
          conv.workspaceUris.some((uri) => uriMatchesCwd(uri, target)),
        ) ?? null
      );
    },
    getConversation: (id) =>
      guard(null, () => {
        const first = rows(AntigravityStoreSql.ById, id)[0];
        return first === undefined ? null : conversationOf(first);
      }),
    listConversations,
    close: () => guard(undefined, () => db.close()),
  };
}
