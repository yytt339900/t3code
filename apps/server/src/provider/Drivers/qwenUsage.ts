// Fork exception to docs/internals/03_providers.md: reads Qwen Code's own token usage ledger.
import type { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  parseTimestampMs,
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type TranscriptUsageFormat,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import { acpAgentUsageProvider } from "@t3tools/shared/acpAgentUsage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const Entry = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  id: Schema.NonEmptyString,
  timestamp: Schema.String,
  sessionId: Schema.String,
  model: Schema.NonEmptyString,
  authType: Schema.optional(Schema.String),
  inputTokens: Schema.optional(Schema.Unknown),
  outputTokens: Schema.optional(Schema.Unknown),
  cachedTokens: Schema.optional(Schema.Unknown),
  thoughtsTokens: Schema.optional(Schema.Unknown),
  totalTokens: Schema.optional(Schema.Unknown),
});
const decodeEntry = Schema.decodeUnknownOption(Entry);

// The sign-in types Qwen Code counts thoughts inside output for (`outputIncludesThoughts`).
const OUTPUT_INCLUDES_THOUGHTS = new Set([
  "openai",
  "openai-responses",
  "qwen-oauth",
  "qwen-subscription",
]);

// Qwen Cloud names DeepSeek Flash snapshots with date/economy suffixes.
const QWEN_DEEPSEEK_FLASH = "deepseek-v4.1-flash";
export const qwenCanonicalModel = (model: string): string =>
  /^deepseek-v4[.-]1-flash(?:-|$)/i.test(model.trim()) ? QWEN_DEEPSEEK_FLASH : model;

/** DashScope's list price stands in for what a Token Plan covers. */
const qwenRateModel = (model: string): string => {
  const canonical = qwenCanonicalModel(model);
  return /^qwen/i.test(canonical) ? `dashscope/${canonical.toLowerCase()}` : canonical;
};

function parseRecord(parsed: unknown): readonly UsageRecord[] {
  const decoded = decodeEntry(parsed);
  if (Option.isNone(decoded)) return [];
  const entry = decoded.value;
  const timestampMs = parseTimestampMs(entry.timestamp);
  if (timestampMs === null) return [];
  const input = tokenCount(entry.inputTokens);
  const recorded = tokenCount(entry.outputTokens);
  const thoughts = tokenCount(entry.thoughtsTokens);
  const total = tokenCount(entry.totalTokens);
  // As Qwen Code does: a total that settles the question wins over the sign-in type.
  const derived = total - input;
  const outputTokens =
    total > 0 && derived >= recorded && derived <= recorded + thoughts
      ? derived
      : OUTPUT_INCLUDES_THOUGHTS.has(entry.authType ?? "")
        ? recorded
        : recorded + thoughts;
  const cachedInputTokens = Math.min(input, tokenCount(entry.cachedTokens));
  const totals = {
    uncachedInputTokens: input - cachedInputTokens,
    cachedInputTokens,
    cacheCreationTokens: 0,
    outputTokens,
    reasoningTokens: Math.min(outputTokens, thoughts),
  };
  if (totalTokens(totals) === 0) return [];
  const model = qwenCanonicalModel(entry.model);
  const rateModel = qwenRateModel(model);
  return [
    {
      provider: "qwen",
      timestampMs,
      model,
      ...(rateModel === model ? {} : { rateModel }),
      sessionId: entry.sessionId,
      totals,
      reportedCostUsd: null,
      speed: "standard",
      dedupeKey: `qwen:${entry.id}`,
    },
  ];
}

const qwenUsageFormat: TranscriptUsageFormat<unknown> = {
  selectFields: {
    schemaVersion: true,
    id: true,
    timestamp: true,
    sessionId: true,
    model: true,
    authType: true,
    inputTokens: true,
    outputTokens: true,
    cachedTokens: true,
    thoughtsTokens: true,
    totalTokens: true,
  },
  usageMarkers: ['"inputTokens"'],
  parseLine: (line) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return [];
    }
    return parseRecord(parsed);
  },
  parseProjected: parseRecord,
};

export const qwenUsageReader: ProviderUsageReader<AcpRegistrySettings, Path.Path> = {
  kind: "transcripts",
  provider: "qwen",
  format: qwenUsageFormat,
  rateModel: qwenRateModel,
  readsInstance: ({ config }) => acpAgentUsageProvider(config) === "qwen",
  directories: Effect.fn("qwenUsageReader.directories")(function* ({ environment }) {
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    // A `runtimeOutputDir` set in Qwen's own settings file is not followed.
    const root =
      environment["QWEN_RUNTIME_DIR"]?.trim() || environment["QWEN_HOME"]?.trim() || "~/.qwen";
    return [{ dir: path.resolve(expandHomePath(root, home), "usage") }];
  }),
};
