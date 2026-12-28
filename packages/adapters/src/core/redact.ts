import { isSecret } from "./secret.ts";

export const REDACTED = "[redacted]";

const Depth = { Cap: 8 } as const;
const Pattern = { Escape: /[.*+?^${}()|[\]\\]/g } as const;

function longestFirst(values: readonly string[]): readonly string[] {
  return [...new Set(values.filter((value) => value !== ""))].sort((a, b) => b.length - a.length);
}

export function redactor(values: readonly string[]): (text: string) => string {
  const sorted = longestFirst(values);
  if (sorted.length === 0) {
    return (text) => text;
  }
  const pattern = new RegExp(sorted.map((value) => value.replace(Pattern.Escape, "\\$&")).join("|"), "g");
  return (text) => text.replace(pattern, REDACTED);
}

/** Redacts a text that comes in pieces. `take` gives what is safe to show; the start of a possible secret waits for the next piece. */
export interface PieceRedactor {
  take(piece: string): string;
}

function mayBegin(secret: string, text: string, at: number): boolean {
  return text.length - at < secret.length && secret.startsWith(text.slice(at));
}

function safePart(text: string, secrets: readonly string[]): { readonly said: string; readonly held: string } {
  let said = "";
  let at = 0;
  while (at < text.length) {
    const from = at;
    if (secrets.some((secret) => mayBegin(secret, text, from))) {
      break;
    }
    const found = secrets.find((secret) => text.startsWith(secret, from));
    said += found === undefined ? text.charAt(at) : REDACTED;
    at += found === undefined ? 1 : found.length;
  }
  return { said, held: text.slice(at) };
}

/** The pieces it gives, joined, are the start of what `redactor` makes of the whole text. */
export function pieceRedactor(values: readonly string[]): PieceRedactor {
  const secrets = longestFirst(values);
  let held = "";
  return {
    take(piece) {
      const next = safePart(`${held}${piece}`, secrets);
      held = next.held;
      return next.said;
    },
  };
}

export function redactValue(value: unknown, redact: (text: string) => string): unknown {
  return walk(value, redact, 0);
}

function walk(value: unknown, redact: (text: string) => string, depth: number): unknown {
  if (typeof value === "string") {
    return redact(value);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (isSecret(value) || depth > Depth.Cap) {
    return REDACTED;
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown) => walk(item, redact, depth + 1));
  }
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    return REDACTED;
  }
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    out[redact(key)] = walk(child, redact, depth + 1);
  }
  return out;
}
