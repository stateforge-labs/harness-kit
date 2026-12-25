import { GUARDS } from "./guards.ts";
import { protectedOutput, releaseProcess } from "./output.ts";
import { runChild } from "./run.ts";

runChild({ input: process.stdin, write: protectedOutput(), release: releaseProcess, exit: (code) => process.exit(code) }, GUARDS);
