// Fork exception to docs/internals/03_providers.md: reads ZCode's own usage database.
import type { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type ProviderUsageScan,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import { acpAgentUsageProvider } from "@t3tools/shared/acpAgentUsage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

interface ModelUsageRow {
  readonly id: unknown;
  readonly session_id: unknown;
  readonly model_id: unknown;
  readonly started_at: unknown;
  readonly input_tokens: unknown;
  readonly output_tokens: unknown;
  readonly reasoning_tokens: unknown;
  readonly cache_creation_input_tokens: unknown;
  readonly cache_read_input_tokens: unknown;
}

/** Z.ai's own list price stands in for what a Coding Plan covers. */
const zcodeRateModel = (model: string): string => {
  const normalized = model.toLowerCase();
  if (normalized === "glm-5.4") return "zai/glm-5.3";
  return normalized.startsWith("glm-") ? `zai/${normalized}` : model;
};

function toRecord(row: ModelUsageRow): UsageRecord | null {
  const { id, session_id: sessionId, model_id: model, started_at: timestampMs } = row;
  if (typeof model !== "string" || model === "" || typeof timestampMs !== "number") return null;
  // ZCode's input count includes both cache counters, and reasoning is part of output.
  const input = tokenCount(row.input_tokens);
  const cachedInputTokens = Math.min(input, tokenCount(row.cache_read_input_tokens));
  const cacheCreationTokens = Math.min(
    input - cachedInputTokens,
    tokenCount(row.cache_creation_input_tokens),
  );
  const outputTokens = tokenCount(row.output_tokens);
  const totals = {
    uncachedInputTokens: input - cachedInputTokens - cacheCreationTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens: Math.min(outputTokens, tokenCount(row.reasoning_tokens)),
  };
  // Failed and cancelled requests are recorded with no tokens.
  if (totalTokens(totals) === 0) return null;
  const rateModel = zcodeRateModel(model);
  return {
    provider: "zcode",
    timestampMs,
    model,
    ...(rateModel === model ? {} : { rateModel }),
    sessionId: typeof sessionId === "string" ? sessionId : "",
    totals,
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: typeof id === "string" ? `zcode:${id}` : null,
  };
}

const readZcodeUsage = Effect.fn("readZcodeUsage")(function* (
  databasePath: string,
  sinceMs: number,
) {
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Fail promptly on live-writer locks instead of stalling the server.
    yield* sql.unsafe("PRAGMA busy_timeout = 100");
    const rows = yield* sql.unsafe<ModelUsageRow>(
      `SELECT id, session_id, model_id, started_at, input_tokens, output_tokens, reasoning_tokens,
         cache_creation_input_tokens, cache_read_input_tokens
       FROM model_usage WHERE started_at >= ? ORDER BY started_at`,
      [sinceMs],
    );
    return rows.flatMap((row) => toRecord(row) ?? []);
  }).pipe(
    (read) => Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(read)),
    // Run the scan on a reader worker so a large database does not block the server's event loop.
    NodeSqliteClient.readOnly,
    Effect.provide(
      NodeSqliteClient.layer({ filename: databasePath, readonly: true, readerWorker: true }),
    ),
  );
});

/** `ZCODE_HOME` is the bridge's name for the data folder; ZCode itself takes the folder's parent. */
const zcodeDatabaseDirectory = Effect.fn("zcodeDatabaseDirectory")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const dataHome = environment["ZCODE_HOME"]?.trim();
  const base = environment["ZCODE_DATA_BASE_DIR"]?.trim();
  const root = dataHome
    ? expandHomePath(dataHome, home)
    : path.join(base ? expandHomePath(base, home) : home, ".zcode");
  return path.resolve(root, "cli", "db");
});

export const zcodeUsageReader: ProviderUsageReader<
  AcpRegistrySettings,
  FileSystem.FileSystem | Path.Path
> = {
  kind: "scan",
  provider: "zcode",
  rateModel: zcodeRateModel,
  readsInstance: ({ config }) => acpAgentUsageProvider(config) === "zcode",
  scan: Effect.fn("zcodeUsageReader.scan")(function* ({ instances, windowStartMs }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directories = new Set<string>();
    for (const { environment } of instances) {
      const directory = yield* zcodeDatabaseDirectory(environment);
      directories.add(
        yield* fileSystem.realPath(directory).pipe(Effect.orElseSucceed(() => directory)),
      );
    }
    return yield* Effect.forEach(directories, (dir) => {
      const database = path.join(dir, "db.sqlite");
      return Effect.gen(function* (): Effect.fn.Return<
        ProviderUsageScan,
        PlatformError.PlatformError | SqlError.SqlError
      > {
        if (!(yield* fileSystem.exists(database))) return { dir, files: null };
        const records = yield* readZcodeUsage(database, windowStartMs);
        return { dir, files: [{ path: database, records }] };
      }).pipe(
        Effect.orElseSucceed((): ProviderUsageScan => ({
          dir,
          files: [],
          status: "failed",
          message: "ZCode usage history could not be read.",
        })),
      );
    });
  }),
};
