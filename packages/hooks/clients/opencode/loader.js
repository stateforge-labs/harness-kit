// The plugin OpenCode loads. It imports the installed bundle at $STATE/current/opencode/harness-hooks.js and hands it
// the context. Any failure (no install, a broken bundle, a throw in setup) leaves OpenCode with no hooks and no error.
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const STATE_NAME = "harness-hooks";

function bundlePath() {
  const data = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return join(data, STATE_NAME, "current", "opencode", "harness-hooks.js");
}

export default {
  id: "harness-hooks-loader",
  async setup(ctx) {
    try {
      const mod = await import(pathToFileURL(bundlePath()).href);
      const plugin = mod?.default;
      if (plugin && typeof plugin.setup === "function") await plugin.setup(ctx);
    } catch {
      return;
    }
  },
};
