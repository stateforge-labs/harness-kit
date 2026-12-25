import { describe, expect, test } from "bun:test";
import { CapabilityName, unsupported, UnsupportedReason } from "../../src/core/capability.ts";
import { OPENCODE_CAPABILITIES } from "../../src/opencode/capabilities.ts";

describe("opencode structured output", () => {
  test("the cli cell is unsupported as not implemented", () => {
    expect(OPENCODE_CAPABILITIES[CapabilityName.StructuredOutput].cli).toEqual(unsupported(UnsupportedReason.NotImplemented));
  });

  test("the sdk cell is there with the measurement that shows it", () => {
    expect(OPENCODE_CAPABILITIES[CapabilityName.StructuredOutput].sdk).toMatchObject({ state: "supported", evidence: { version: "2.5.1" } });
  });
});
