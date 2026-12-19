import { runInstallHelper } from "./helper.ts";

// The plain-module entry of the install helper: the runtime path (no binary for the platform) runs `<node|bun> install/helper.mjs <command>`.
process.exitCode = await runInstallHelper(process.argv.slice(2));
