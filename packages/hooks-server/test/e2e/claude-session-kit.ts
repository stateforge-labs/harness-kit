import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// A model of what Claude Code 2.1.353 does at a session start with a directory marketplace, as MEASURED (capture 2026-12-20,
// docs: https://code.claude.com/docs/en/plugins/loading "In-place and copied plugins"). It models only what the capture shows:
//
//   - Claude records the marketplace location (`installLocation` in plugins/known_marketplaces.json) at a start.
//   - When the path in settings.json (extraKnownMarketplaces) differs from the recorded one, the NEXT start still loads the plugin in
//     place from the RECORDED (old) location; it re-fetches the new source and records it at that start, so the start after loads the new one.
//     (capture cases A, D, E, F)
//   - A recorded location that is gone loads no hooks at that start (capture case E).
//   - Same-path edits load at once (cases B, C).
//
// Not modelled: the plugin cache (no cache dir is made for a relative-path plugin of a directory marketplace), versions, other settings.
// The record is written by this model only, never by the installer (Claude's own file).

const PLUGIN = "harness-hooks";
const MARKETPLACE = "harness-hooks";

export interface Started {
  /** Where the hooks of this start were loaded from, or undefined when nothing was loaded. */
  loadedFrom: string | undefined;
  /** Every handler the start would run, by event. */
  hooks: Array<{ event: string; handler: Record<string, unknown> }>;
}

const knownFile = (claudeDir: string): string => join(claudeDir, "plugins", "known_marketplaces.json");

function settingsPath(claudeDir: string): string | undefined {
  const settings = JSON.parse(readFileSync(join(claudeDir, "settings.json"), "utf8")) as { extraKnownMarketplaces?: Record<string, { source?: { path?: string } }>; enabledPlugins?: Record<string, unknown> };
  // Claude's start with the plugin not enabled was not measured: the model does not guess it.
  if (settings.enabledPlugins?.[`${PLUGIN}@${MARKETPLACE}`] !== true) throw new Error("unmeasured: a Claude Code start with harness-hooks@harness-hooks not enabled in settings.json (the capture has no such case)");
  return settings.extraKnownMarketplaces?.[MARKETPLACE]?.source?.path;
}

function hooksAt(location: string): Started["hooks"] {
  const file = join(location, PLUGIN, "hooks", "hooks.json");
  if (!existsSync(file)) return [];
  const doc = JSON.parse(readFileSync(file, "utf8")) as { hooks?: Record<string, Array<{ hooks?: Array<Record<string, unknown>> }>> };
  return Object.entries(doc.hooks ?? {}).flatMap(([event, groups]) => groups.flatMap((g) => (g.hooks ?? []).map((handler) => ({ event, handler }))));
}

/** One Claude Code session start in `claudeDir`. */
export function startClaude(claudeDir: string): Started {
  const wanted = settingsPath(claudeDir);
  const file = knownFile(claudeDir);
  const recorded = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, { installLocation?: string }>)[MARKETPLACE]?.installLocation : undefined;
  const from = recorded ?? wanted;
  const loadedFrom = from !== undefined && existsSync(from) ? from : undefined;
  const started: Started = { loadedFrom, hooks: loadedFrom === undefined ? [] : hooksAt(loadedFrom) };
  if (wanted !== undefined) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ [MARKETPLACE]: { installLocation: wanted } }, null, 2)}\n`);
  }
  return started;
}
