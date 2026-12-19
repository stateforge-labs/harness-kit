// harness-hooks: the multi-call binary (contract C3). `hook` is the fast path and loads nothing else; the other commands are imported
// when they run. Compile: bun build --compile --bytecode --format esm --minify ... (packages/hooks-server/scripts/build-install.ts).
import { clientVersion } from "../../src/env.ts";
import { runHook } from "./hook.ts";
import { refreshDue } from "../opencode/refresh-due.ts";
import { CLI_COMMANDS, Command, EMPTY_ANSWER, EXIT_OK, HARNESS_PATTERN, PRODUCT, SESSION_START, USAGE } from "./constants.ts";

const [command = "", ...rest] = process.argv.slice(2);

if (command === Command.Hook) {
  const [harness = "", event] = rest;
  // Exit 0 on every hook path (a harness reads another code as a hook error, or for 2 as a block): a bad name only gets the usage line.
  const valid = HARNESS_PATTERN.test(harness);
  if (!valid) await Bun.write(Bun.stderr, `${USAGE}\n`).catch(() => undefined);
  const answer = valid ? await runHook(harness, event) : EMPTY_ANSWER;
  // A closed stdout (EPIPE) must not turn into a stack trace and a non-zero exit.
  await Bun.write(Bun.stdout, `${answer}\n`).catch(() => undefined);
  // As run-shim.sh does: at SessionStart, after the answer, the daily `install.sh --refresh` (detached; it re-negotiates when a harness
  // was upgraded). Only on that event, so the other hooks load nothing more.
  if (event === SESSION_START) {
    const plan = refreshDue();
    if (plan) (await import("../opencode/refresh.ts")).startRefresh(undefined, plan);
  }
  process.exit(EXIT_OK);
} else if (command === Command.Version || command === "--version") {
  await Bun.write(Bun.stdout, `${PRODUCT} ${clientVersion()}\n`);
  process.exit(EXIT_OK);
} else if (command === Command.InstallHelper) {
  const { runInstallHelper } = await import("../install/helper.ts");
  process.exit(await runInstallHelper(rest));
} else if (CLI_COMMANDS.has(command) || command === "" || command === "--help" || command === "help") {
  // The CLI reads process.argv itself and exits when it is done.
  await import("../agent/cli.ts");
} else {
  await Bun.write(Bun.stderr, `${PRODUCT}: unknown command: ${command}\n`);
  process.exit(2);
}
