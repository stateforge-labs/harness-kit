import { runInstallHelper } from "../../../hooks/clients/install/helper.ts";

// The entry of the stand-in `harness-hooks` binary the G13 installer tests compile: item B's binary entry is built in parallel, so this one
// has only what install.sh needs from it (install-helper, version) and the G12 commands (agent, login, status, logout) from the agent's CLI.
// The G12 agent starts itself with `<execPath> <script> agent`; in a compiled file the script is a virtual path the binary does not need.
if (process.argv[2]?.startsWith("/$bunfs/")) process.argv.splice(2, 1);
const [command, ...rest] = process.argv.slice(2);
if (command === "install-helper") process.exit(await runInstallHelper(rest));
if (command === "version") {
  console.log("harness-hooks test-binary");
  process.exit(0);
}
await import("../../../hooks/clients/agent/cli.ts");
