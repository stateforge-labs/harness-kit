import { ANTIGRAVITY_FACTS } from "../antigravity/facts.ts";
import { CLAUDE_FACTS } from "../claude/facts.ts";
import { OPENCODE_FACTS } from "../opencode/facts.ts";
import { deepFreeze } from "../core/profile.ts";
import type { DriverFacts } from "../driver/port.ts";
import { declarationFrom, type HarnessDeclaration } from "./build.ts";
import { canonicalDigest } from "./digest.ts";

export { DECLARATION_VERSION, type HarnessDeclaration } from "./build.ts";
export { AccountKind, type Account } from "../core/declared.ts";
export type { ClaudeHarnessOptions } from "../claude/harness-options.ts";

const BUILTIN: readonly DriverFacts<string>[] = [CLAUDE_FACTS, OPENCODE_FACTS, ANTIGRAVITY_FACTS];

const DECLARATIONS: readonly HarnessDeclaration[] = deepFreeze(BUILTIN.map(declarationFrom).filter((declaration) => declaration !== null));

/** The declarations of the built-in harnesses that have an agent engine. */
export function harnessDeclarations(): readonly HarnessDeclaration[] {
  return DECLARATIONS;
}

/** The declaration of the harness with this word or alias, or null. */
export function declarationOf(word: string): HarnessDeclaration | null {
  return DECLARATIONS.find(({ harness }) => harness.word === word || harness.also.includes(word)) ?? null;
}

/** The fingerprint of `harnessDeclarations()`, to compare two builds of this package. */
export function declarationDigest(): string {
  return canonicalDigest(DECLARATIONS);
}
