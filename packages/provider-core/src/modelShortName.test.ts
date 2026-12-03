import { describe, expect, it } from "vite-plus/test";

import {
  modelShortName,
  stripLeadingModelQualifier,
  stripLeadingModelTag,
} from "./modelShortName.ts";

describe("modelShortName", () => {
  it.each([
    ["Claude Opus 5.5", ["Claude "], "Opus 5.5"],
    ["GPT-6.1-Sol", ["GPT-"], "6.1 Sol"],
    ["GPT 6.0 Astra", ["GPT-", "GPT "], "6.0 Astra"],
    ["Grok 4 Pro", [], undefined],
    ["Claude Opus 5.5", [], "Opus 5.5"],
    ["NVIDIA: Nemotron 3 Super", [], "Nemotron 3 Super"],
    ["GPT-5.5", ["GPT-"], undefined],
    ["Gemini 3.1 Pro", ["Gemini "], "3.1 Pro"],
    ["[QwenCloud Token Plan] Qwen3.5-Plus", [], "Qwen3.5-Plus"],
    ["[QwenCloud Token Plan] Claude Opus 5.5", [], "Opus 5.5"],
    ["[default]", [], undefined],
  ] as const)("gives %s on families %j the short name %s", (name, families, expected) => {
    expect(modelShortName(name, families)).toBe(expected);
  });
});

describe("stripLeadingModelTag", () => {
  it.each([
    ["[QwenCloud Token Plan] qwen3-coder-plus", "qwen3-coder-plus"],
    ["[Plan A] [Tier B] DeepSeek-V3", "DeepSeek-V3"],
    ["Claude Haiku 4.5 [1m]", "Claude Haiku 4.5 [1m]"],
    ["[default]", "[default]"],
  ] as const)("maps %s to %s", (name, expected) => {
    expect(stripLeadingModelTag(name)).toBe(expected);
  });
});

describe("stripLeadingModelQualifier", () => {
  it("strips bracket tags before a repeating sub-provider qualifier", () => {
    expect(stripLeadingModelQualifier("[QwenCloud Token Plan] QwenCloud: qwen3", "QwenCloud")).toBe(
      "qwen3",
    );
    expect(stripLeadingModelQualifier("Claude Haiku 4.5 [1m]", undefined)).toBe(
      "Claude Haiku 4.5 [1m]",
    );
  });
});
