// A name alone never lets a tool of a server through: its server has to be named with it.
import { describe, expect, test } from "bun:test";
import { Harness, Kind, Pipeline, toolAllowlist, type Deny, type HookContext, type NeutralKind, type ToolAllowlistOptions } from "../src/index.ts";

const DENY: Deny = { reason: "not on the list" };
const rules = { block: [], warn: [] } as unknown as HookContext["rules"];

const ctxOf = (name: string, server: string | null, kind: NeutralKind = Kind.PreTool): HookContext => ({
  event: { harness: Harness.Claude, kind, native: kind, session: "s", tool: { name, callId: null, input: null, server } },
  rules,
  raw: {},
});

const ask = (allow: ToolAllowlistOptions["allow"], name: string, server: string | null, kind?: NeutralKind) =>
  new Pipeline().use(toolAllowlist({ allow, deny: DENY })).run(ctxOf(name, server, kind));

describe("a text or a pattern entry", () => {
  for (const [form, allow] of [["text", ["Read"]], ["pattern", [/^Read$/]]] as const) {
    test(`${form}: fits a tool of no server`, async () => {
      expect(await ask(allow, "Read", null)).toEqual({});
    });

    test(`${form}: does not fit a tool of a server with that name`, async () => {
      expect(await ask(allow, "Read", "docs")).toEqual({ deny: DENY });
    });
  }
});

describe("a server and tool entry", () => {
  const allow = [{ server: "docs", tool: "Read" }];

  test("fits that tool of that server", async () => {
    expect(await ask(allow, "Read", "docs")).toEqual({});
  });

  test("answers its permission request", async () => {
    expect(await ask(allow, "Read", "docs", Kind.PermissionRequest)).toEqual({ allow: true });
  });

  for (const [name, server] of [["Read", "mail"], ["Read", null], ["Write", "docs"]] as const) {
    test(`does not fit ${name} of ${server ?? "no server"}`, async () => {
      expect(await ask(allow, name, server)).toEqual({ deny: DENY });
    });
  }

  test("stands beside text entries", async () => {
    expect(await ask(["Grep", ...allow], "Grep", null)).toEqual({});
  });
});

describe("the function form", () => {
  test("is given the name and the server", async () => {
    const asked: (string | null)[][] = [];
    const allow = (name: string, server: string | null): boolean => {
      asked.push([name, server]);
      return server === "docs";
    };
    expect(await ask(allow, "Read", "docs")).toEqual({});
    expect(await ask(allow, "Read", null)).toEqual({ deny: DENY });
    expect(asked).toEqual([["Read", "docs"], ["Read", null]]);
  });
});
