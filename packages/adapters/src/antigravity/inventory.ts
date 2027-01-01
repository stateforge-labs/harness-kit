function lines(stdout: string): string[] {
  return stdout.replace(/\r?\n$/, "").split(/\r?\n/);
}

function identifiers(rows: string[], pattern: RegExp): readonly string[] | null {
  const ids: string[] = [];
  for (const row of rows) {
    const id = pattern.exec(row)?.[1];
    if (!id) return null;
    ids.push(id);
  }
  return ids;
}

export function listModels(stdout: string): readonly string[] | null {
  return identifiers(lines(stdout), /^(\w[\w.-]*(?:\/\w[\w.-]*)?)\t\S[^\t\r\n]*$/);
}

export function listAgents(stdout: string): readonly string[] | null {
  return stdout === "" ? [] : identifiers(lines(stdout), /^([\p{L}\p{N}_][\p{L}\p{N}_.-]*)$/u);
}

const SESSION = /^([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}) +\d+(?:\.\d+)? [KMGT]?B +\d{4}-\d\d-\d\d \d\d:\d\d +[a-z]+ +\S.*$/i;

export function listSessions(stdout: string, requestedLimit?: number): readonly string[] | null {
  const [summary = "", blank, header = "", ...rows] = lines(stdout);
  if (summary === "No saved conversations found." && blank === undefined) return [];
  const total = Number(/^Saved conversations: ([1-9]\d*) \(total \d+(?:\.\d+)? [KMGT]?B\)$/.exec(summary)?.[1]);
  if (!Number.isSafeInteger(total) || blank !== "" || !/^ID +SIZE +MODIFIED +STATUS +TITLE$/.test(header)) return null;
  const footer = rows.at(-2) === "" ? rows.splice(-2)[1] : undefined;
  if (!rows.length || rows.length > total) return null;
  if (requestedLimit !== undefined && rows.length < Math.min(total, requestedLimit)) return null;
  const expected = rows.length < total ? `Showing ${rows.length} of ${total} conversations (use --limit 0 to show all).` : undefined;
  return footer === expected ? identifiers(rows, SESSION) : null;
}
