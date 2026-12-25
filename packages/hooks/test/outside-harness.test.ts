import { describe, expect, test } from "bun:test";
import { Kind, Pipeline, type NeutralEvent } from "../src/index.ts";

describe("an engine written outside the library", () => {
  test("types its events with its own harness word and runs them through a pipeline", async () => {
    const event: NeutralEvent = { harness: "parrot", kind: Kind.PreTool, native: "peck", session: null };
    const heard: string[] = [];
    const pipeline = new Pipeline().use((ctx, next) => {
      heard.push(ctx.event.harness);
      return next();
    });
    await pipeline.run({ event, rules: {}, raw: {} });
    expect(heard).toEqual(["parrot"]);
  });
});
