import { obj, parseJson } from "../core/rows.ts";

const SESSION_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

/** Claude resumes by sessionId. The separate id identifies a background job. */
export function listSessions(stdout: string): readonly string[] | null {
  const sessions = parseJson(stdout);
  if (!Array.isArray(sessions)) return null;
  const ids: string[] = [];
  for (const session of sessions) {
    const { kind, sessionId } = obj(session);
    if (kind !== "interactive" && kind !== "background") return null;
    if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) return null;
    ids.push(sessionId);
  }
  return ids;
}
