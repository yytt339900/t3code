import { assert, describe, it } from "@effect/vitest";
import {
  IsoDateTime,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { isAccountInCooldown } from "./AccountPool.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    const queries = yield* Queue.unbounded<number>();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.mock(ProviderRegistry.ProviderRegistry)({ streamChanges: Stream.never }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
                Effect.as([]),
              ),
            // One armed thread resets at 60s.
            getLimitRecoveryWakeAt: (now) =>
              Effect.succeed(
                DateTime.toEpochMillis(now) < startMs + 60_000 ? startMs + 60_000 : null,
              ),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: false,
            } as never),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);
      yield* Queue.offer(events, {
        type: "turn-item.updated",
        payload: { type: "assistant_message" },
      } as never);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(events, { type: "run.updated", payload: { status: "failed" } } as never);
      yield* TestClock.adjust("5 seconds");
      // A streaming item at 90s does not wake it; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(layer));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
  return candidate;
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it("arms a reset that is exactly 24 hours overdue", () => {
    const thread = failedThread(30 * HOUR_MS, 24 * HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it("does not arm a reset that is 24 hours and 1ms overdue", () => {
    const thread = failedThread(30 * HOUR_MS, 24 * HOUR_MS + 1);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
  });
});

const SWITCH_NOW_MS = Date.parse("2026-12-01T12:00:00.000Z");
const SWITCH_MODEL = "gpt-6.2-sol";

const codexAccount = (instanceId: string, usedPercent: number, hasUsageCredits: boolean) => {
  const window: ServerProviderUsageWindow = {
    id: "primary",
    kind: "session",
    label: "5-hour",
    usedPercent,
    resetsAt: IsoDateTime.make("2026-12-01T17:00:00.000Z"),
  };
  const provider: ServerProvider = {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: IsoDateTime.make("2026-12-01T11:59:00.000Z"),
    models: [{ slug: SWITCH_MODEL, name: SWITCH_MODEL, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: IsoDateTime.make("2026-12-01T11:59:00.000Z"),
      windows: [window],
      hasUsageCredits,
    },
  };
  return provider;
};

const quotaSwitchFixture = (input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly runStatus: "interrupted" | "completed";
  readonly extraRun?: boolean;
  readonly poolEnabled?: boolean;
}) =>
  Effect.gen(function* () {
    const commands = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
    const queried = yield* Queue.unbounded<string>();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const threadId = ThreadId.make("thread:quota-switch");
    const runId = RunId.make("run:quota-switch");
    const candidates: ReadonlyArray<ProjectionStore.ProjectionQuotaSwitchCandidate> = [
      {
        threadId,
        projectId: ProjectId.make("project:quota-switch"),
        runId,
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex-main"),
          model: SWITCH_MODEL,
        },
      },
    ];
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            streamChanges: Stream.never,
            getProviders: Effect.succeed(input.providers),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () => Effect.succeed([]),
            getLimitRecoveryWakeAt: () => Effect.succeed(null),
            getQuotaSwitchCandidates: (query: { readonly instanceId: ProviderInstanceId }) =>
              Queue.offer(queried, query.instanceId).pipe(Effect.as(candidates)),
            getThreadProjection: () =>
              Effect.succeed({
                thread: {
                  id: threadId,
                  archivedAt: null,
                  deletedAt: null,
                  settledOverride: null,
                },
                runs: [
                  { id: runId, status: input.runStatus },
                  ...(input.extraRun ? [{ id: RunId.make("run:newer"), status: "running" }] : []),
                ],
                runtimeRequests: [],
              } as never),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            dispatch: (command: OrchestrationV2ServerCommand) =>
              Effect.gen(function* () {
                yield* Queue.offer(commands, command);
                if (command.type === "run.interrupt") {
                  yield* Queue.offer(events, {
                    type: "run.updated",
                    threadId,
                    payload: { id: runId, status: input.runStatus },
                  } as never);
                  return { storedEvents: [] } as never;
                }
                return { storedEvents: [{ event: { type: "run.created" } }] } as never;
              }),
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              accountPoolEnabled: input.poolEnabled ?? true,
              accountPoolStrategy: "quota_aware",
              autoResumeLimitedThreads: false,
              snoozeLimitedThreads: false,
              providerInstances: {
                [ProviderInstanceId.make("codex-main")]: {
                  driver: ProviderDriverKind.make("codex"),
                  enabled: true,
                },
                [ProviderInstanceId.make("codex-backup")]: {
                  driver: ProviderDriverKind.make("codex"),
                  enabled: true,
                },
              },
              projectSettingsOverrides: {},
            } as never),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    return { commands, queried, layer };
  });

describe("mid-turn quota switch", () => {
  it.effect("interrupts a silently-burning turn and continues on a subscription account", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(SWITCH_NOW_MS);
      const main = codexAccount("codex-main", 100, true);
      const backup = codexAccount("codex-backup", 20, false);
      const { commands, layer } = yield* quotaSwitchFixture({
        providers: [main, backup],
        runStatus: "interrupted",
      });
      yield* Effect.gen(function* () {
        const interrupt = yield* Queue.take(commands);
        assert.equal(interrupt.type, "run.interrupt");
        const continuation = yield* Queue.take(commands);
        assert.equal(continuation.type, "message.dispatch");
        if (continuation.type === "message.dispatch") {
          assert.equal(continuation.modelSelection?.instanceId, backup.instanceId);
          assert.equal(continuation.modelSelection?.model, SWITCH_MODEL);
          assert.equal(continuation.text, "Continue where you left off.");
          assert.equal(continuation.createdBy, "agent");
          assert.equal(continuation.creationSource, "server");
        }
        assert.isTrue(isAccountInCooldown(main.instanceId, SWITCH_NOW_MS));
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("never moves a turn from one credits balance to another", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(SWITCH_NOW_MS);
      const main = codexAccount("codex-main", 100, true);
      const backup = codexAccount("codex-backup", 100, true);
      const { commands, queried, layer } = yield* quotaSwitchFixture({
        providers: [main, backup],
        runStatus: "interrupted",
      });
      yield* Effect.gen(function* () {
        yield* Queue.take(queried);
        yield* Queue.take(queried);
        yield* TestClock.adjust("1 second");
        assert.isTrue(Option.isNone(yield* Queue.poll(commands)));
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("leaves running turns alone when the pool is disabled", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(SWITCH_NOW_MS);
      const main = codexAccount("codex-main", 100, true);
      const backup = codexAccount("codex-backup", 20, false);
      const { commands, queried, layer } = yield* quotaSwitchFixture({
        providers: [main, backup],
        runStatus: "interrupted",
        poolEnabled: false,
      });
      yield* Effect.gen(function* () {
        yield* TestClock.adjust("1 second");
        assert.isTrue(Option.isNone(yield* Queue.poll(queried)));
        assert.isTrue(Option.isNone(yield* Queue.poll(commands)));
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("does not continue a turn that completed while the interrupt landed", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(SWITCH_NOW_MS);
      const main = codexAccount("codex-main", 100, true);
      const backup = codexAccount("codex-backup", 20, false);
      const { commands, layer } = yield* quotaSwitchFixture({
        providers: [main, backup],
        runStatus: "completed",
      });
      yield* Effect.gen(function* () {
        const interrupt = yield* Queue.take(commands);
        assert.equal(interrupt.type, "run.interrupt");
        yield* TestClock.adjust("1 second");
        assert.isTrue(Option.isNone(yield* Queue.poll(commands)));
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("does not continue over a newer run on the thread", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(SWITCH_NOW_MS);
      const main = codexAccount("codex-main", 100, true);
      const backup = codexAccount("codex-backup", 20, false);
      const { commands, layer } = yield* quotaSwitchFixture({
        providers: [main, backup],
        runStatus: "interrupted",
        extraRun: true,
      });
      yield* Effect.gen(function* () {
        const interrupt = yield* Queue.take(commands);
        assert.equal(interrupt.type, "run.interrupt");
        yield* TestClock.adjust("1 second");
        assert.isTrue(Option.isNone(yield* Queue.poll(commands)));
      }).pipe(Effect.provide(layer));
    }),
  );
});
