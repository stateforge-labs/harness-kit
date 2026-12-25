import { harnessOptionsSchema } from "../core/harness-options-schema.ts";
import { ContractText, FORBIDDEN_MEMBER_PAIRS, FORBIDDEN_MEMBER_WORDS, MEMBER_WORD_SEPARATORS, SchemaKeyword } from "./contract-constants.ts";
import type { HarnessDriver } from "./port.ts";

type SchemaNode = Readonly<Record<string, unknown>>;

const isUpper = (char: string): boolean => char !== char.toLowerCase();
const isLower = (char: string): boolean => char !== char.toUpperCase();

function startsWord(chars: readonly string[], at: number): boolean {
  const char = chars[at] as string;
  if (!isUpper(char)) {
    return false;
  }
  const before = chars[at - 1] ?? "";
  const after = chars[at + 1] ?? "";
  return isLower(before) || (isUpper(before) && isLower(after));
}

function wordsOf(name: string): readonly string[] {
  const chars = [...name];
  const spaced = chars.map((char, at) => {
    if (MEMBER_WORD_SEPARATORS.includes(char)) {
      return " ";
    }
    return startsWord(chars, at) ? ` ${char}` : char;
  });
  return spaced.join("").toLowerCase().split(" ").filter((word) => word !== "");
}

function isForbiddenName(name: string): boolean {
  const words = wordsOf(name);
  const joined = words.join("");
  const single = words.some((word) => FORBIDDEN_MEMBER_WORDS.includes(word));
  const paired = FORBIDDEN_MEMBER_PAIRS.some((pair) => joined.includes(pair));
  return single || paired;
}

const isNode = (value: unknown): value is SchemaNode => typeof value === "object" && value !== null && !Array.isArray(value);

function acceptsAnything(node: SchemaNode): boolean {
  return !SchemaKeyword.Constraints.some((keyword) => Object.hasOwn(node, keyword));
}

function nameProblems(members: SchemaNode, at: string): string[] {
  return Object.keys(members)
    .filter(isForbiddenName)
    .map((name) => `${at}.${name}: ${ContractText.ForbiddenMember}`);
}

function keywordProblems(keyword: string, value: unknown, at: string): string[] {
  if (SchemaKeyword.Values.includes(keyword)) {
    return [];
  }
  if (SchemaKeyword.Maps.includes(keyword) && isNode(value)) {
    const named = SchemaKeyword.Members.includes(keyword) ? nameProblems(value, at) : [];
    return [...named, ...Object.entries(value).flatMap(([name, child]) => schemaProblems(child, `${at}.${name}`))];
  }
  if (Array.isArray(value)) {
    return value.flatMap((child: unknown) => schemaProblems(child, at));
  }
  return isNode(value) ? schemaProblems(value, at) : [];
}

function schemaProblems(node: unknown, at: string): string[] {
  if (!isNode(node)) {
    return [];
  }
  if (acceptsAnything(node)) {
    return [`${at}: ${ContractText.AnyValue}`];
  }
  const open = node[SchemaKeyword.Type] === SchemaKeyword.Object && node[SchemaKeyword.Additional] !== false;
  const own = open ? [`${at}: ${ContractText.OpenObject}`] : [];
  return [...own, ...Object.entries(node).flatMap(([keyword, value]) => keywordProblems(keyword, value, at))];
}

/** What is wrong with the special options a driver declares: a forbidden member name, or a shape that lets one in. */
export function harnessOptionsProblems<I extends string>(driver: HarnessDriver<I>): string[] {
  const schema = driver.harnessOptions?.schema;
  if (schema === undefined) {
    return [];
  }
  const json = harnessOptionsSchema(schema);
  const top = json[SchemaKeyword.Type] === SchemaKeyword.Object ? [] : [`${SchemaKeyword.Root}: ${ContractText.NotAnObject}`];
  return [...top, ...schemaProblems(json, SchemaKeyword.Root)];
}
