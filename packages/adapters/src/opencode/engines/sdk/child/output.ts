import { CLOSE_LIMIT_MS } from "../constants.ts";

/** Keeps the real write of stdout for the protocol and turns every other write into one to stderr. */
export function protectedOutput(): (line: string) => void {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = process.stderr.write.bind(process.stderr);
  process.stdout.on("error", () => undefined);
  return (line) => {
    write(line);
  };
}

/** Lets the process end by itself once the library is closed, and ends it if something keeps it running. */
export function releaseProcess(code: number): void {
  process.exitCode = code;
  process.stdin.destroy();
  setTimeout(() => process.exit(code), CLOSE_LIMIT_MS).unref();
}
