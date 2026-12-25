import { GUARDS } from "./guards.ts";
import { protectedOutput } from "./output.ts";
import { runChild } from "./run.ts";

runChild({ input: process.stdin, write: protectedOutput(), exit: (code) => process.exit(code) }, GUARDS);
