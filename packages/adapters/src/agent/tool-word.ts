const WORD_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-";
const OTHER_CHAR = "_";

/** The word a server or tool name becomes in the name the model sees: every other character is replaced. */
export function toolWord(name: string): string {
  return name
    .split("")
    .map((char) => (WORD_CHARS.includes(char) ? char : OTHER_CHAR))
    .join("");
}
