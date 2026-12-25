/** Keeps the real write of stdout for the protocol and turns every other write into one to stderr. */
export function protectedOutput(): (line: string) => void {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = process.stderr.write.bind(process.stderr);
  process.stdout.on("error", () => undefined);
  return (line) => {
    write(line);
  };
}
