import type { Drivers, HarnessDriver } from "./port.ts";

type Table = Readonly<Record<string, HarnessDriver<string>>>;

function declaredWords(driver: HarnessDriver<string>): readonly string[] {
  return [...(driver.word === undefined ? [] : [driver.word]), ...(driver.also ?? [])];
}

const wordsOf = (table: Table, key: string): readonly string[] => [...new Set([key, ...declaredWords(table[key] as HarnessDriver<string>)])];

/** The key of the driver that answers to this word: its key first, then the words and aliases the drivers declare. */
export function driverKeyOf<H extends string>(drivers: Drivers<H>, word: string): string | null {
  if (Object.hasOwn(drivers, word)) {
    return word;
  }
  const table = drivers as unknown as Table;
  return Object.keys(table).find((key) => wordsOf(table, key).includes(word)) ?? null;
}

/** The first word that two drivers answer to, or null. */
export function sharedWord<H extends string>(drivers: Drivers<H>): string | null {
  const table = drivers as unknown as Table;
  const all = Object.keys(table).flatMap((key) => wordsOf(table, key));
  return all.find((word, at) => all.indexOf(word) !== at) ?? null;
}
