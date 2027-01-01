import { obj, parseRow } from "../core/rows.ts";

export function listModels(stdout: string): readonly string[] | null {
  const models = parseRow(stdout)?.models;
  if (!Array.isArray(models)) return null;
  const slugs: string[] = [];
  for (const model of models) {
    const { slug } = obj(model);
    if (typeof slug !== "string") return null;
    slugs.push(slug);
  }
  return slugs;
}
