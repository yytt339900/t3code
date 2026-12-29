import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { getDisplayModelName, getTriggerDisplayModelName } from "./providerIconUtils";

describe("providerIconUtils", () => {
  it("strips leading bracketed plan prefixes from display model names", () => {
    expect(
      getDisplayModelName({
        slug: "qwen3-coder-plus",
        name: "[QwenCloud Token Plan] qwen3-coder-plus",
      }),
    ).toBe("qwen3-coder-plus");

    expect(
      getDisplayModelName({
        slug: "claude-haiku-4-5[1m]",
        name: "Claude Haiku 4.5 [1m]",
      }),
    ).toBe("Claude Haiku 4.5 [1m]");
  });

  it("strips leading bracketed prefixes before shortening trigger names", () => {
    expect(
      getTriggerDisplayModelName(
        {
          slug: "qwen3-coder-plus",
          name: "[QwenCloud Token Plan] qwen3-coder-plus",
        },
        ProviderDriverKind.make("acpRegistry"),
      ),
    ).toBe("qwen3-coder-plus");

    expect(
      getTriggerDisplayModelName(
        {
          slug: "claude-opus-5-5",
          name: "[QwenCloud Token Plan] Claude Opus 5.5",
        },
        ProviderDriverKind.make("acpRegistry"),
      ),
    ).toBe("Opus 5.5");
  });
});
