const NEWLINE = "\n";

/** Cuts a stream of text into lines. A line over the limit is told once and nothing is read after it. */
export function lineReader(limit: number, onLine: (line: string) => void, onOverflow: () => void): (chunk: string) => void {
  let rest = "";
  let over = false;
  const refuse = (): void => {
    over = true;
    rest = "";
    onOverflow();
  };
  return (chunk) => {
    if (over) {
      return;
    }
    const parts = (rest + chunk).split(NEWLINE);
    rest = parts.pop() ?? "";
    for (const line of parts) {
      if (line.length > limit) {
        refuse();
        return;
      }
      onLine(line);
    }
    if (rest.length > limit) {
      refuse();
    }
  };
}
