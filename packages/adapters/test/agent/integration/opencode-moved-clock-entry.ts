// The real library for the tests only, loaded as the child's entry: its clock is two days ahead once the file that
// AGENT_TEST_CLOCK names is there.
import { existsSync } from "node:fs";
import type { LibraryModule } from "../../../src/opencode/engines/sdk/child/library.ts";

const TWO_DAYS_MS = 172_800_000;
const clock = process.env["AGENT_TEST_CLOCK"] ?? "";
const realNow = Date.now.bind(Date);
Date.now = () => realNow() + (existsSync(clock) ? TWO_DAYS_MS : 0);

const real = (await import(process.env["AGENT_TEST_ENTRY"] ?? "")) as LibraryModule;

export const OpenCode = real.OpenCode;
