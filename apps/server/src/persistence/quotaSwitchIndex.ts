import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const ensureQuotaSwitchIndex = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // ProjectionStore.getQuotaSwitchCandidates drives from the running runs of one account.
  // Only running runs are indexed, so the index stays a handful of rows. Keep the expression
  // and WHERE identical to that query's.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_runs_running_instance_idx
    ON orchestration_v2_projection_runs(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.providerInstanceId') END
    )
    WHERE status = 'running'
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_native_subagents_active_instance_idx
    ON orchestration_v2_projection_subagents(provider_instance_id)
    WHERE origin = 'provider_native' AND status IN ('pending', 'running', 'waiting')
  `;
});
