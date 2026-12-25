import { describe, expect, test } from "bun:test";
import { hooksOf } from "../../../src/agent/prepare.ts";
import { HookPoint } from "../../../src/agent/constants.ts";
import { builtinDrivers } from "../../../src/drivers.ts";
import { fakeDriver } from "../../support/fake-driver.ts";

const POINTS = Object.values(HookPoint);
const { claude, codex, opencode } = builtinDrivers();

describe("the hook support a driver declares", () => {
  test("Claude is supported at the measured points and emulated at session start", () => {
    const hooks = hooksOf(claude);
    for (const point of POINTS.filter((candidate) => candidate !== HookPoint.SessionStart)) {
      expect(hooks[point].state).toBe("supported");
    }
    expect(hooks[HookPoint.SessionStart].state).toBe("emulated");
  });

  for (const [id, hooks] of [[codex.id, hooksOf(codex)], [opencode.id, hooksOf(opencode)]] as const) {
    test(`${id} has no measured hook point`, () => {
      for (const point of POINTS) {
        expect(hooks[point].state).toBe("unmeasured");
      }
    });
  }

  test("a driver that declares no hooks supports none", () => {
    const hooks = hooksOf(fakeDriver());
    for (const point of POINTS) {
      expect(hooks[point].state).toBe("unsupported");
    }
  });
});
