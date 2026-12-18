import { noticeOnce, type AgentSettings } from "../shim/agent-client.ts";
import { NOT_LOGGED_IN_NOTICE } from "../shim/agent-constants.ts";
import type { PluginContext } from "./context.ts";

const PLUGIN_ID = "harness-hooks";
const HARNESS = "opencode";
const NO_SESSION = "none";

let show: (message: string) => void = (message) => void process.stderr.write(`${message}\n`);
const told = new Set<string>();

/** Where the notice goes: a toast, else the log of the client, else stderr. Called once per plugin setup. */
export function setNoticeSink(ctx: PluginContext): void {
  const { client } = ctx;
  const toast = client?.tui?.showToast;
  const log = client?.app?.log;
  if (typeof toast === "function") {
    show = (message) => void Promise.resolve(toast.call(client?.tui, { body: { message, variant: "warning" } })).catch(() => undefined);
  } else if (typeof log === "function") {
    show = (message) => void Promise.resolve(log.call(client?.app, { body: { service: PLUGIN_ID, level: "warn", message } })).catch(() => undefined);
  } else {
    show = (message) => void process.stderr.write(`${message}\n`);
  }
}

/** Shows "not logged in" once per OpenCode session (in memory, and by a stamp file in the socket directory). */
export function announceNotLoggedIn(agent: AgentSettings, session: string | undefined): void {
  const key = session ?? NO_SESSION;
  if (told.has(key)) return;
  told.add(key);
  if (noticeOnce(agent, HARNESS, session)) show(NOT_LOGGED_IN_NOTICE);
}
