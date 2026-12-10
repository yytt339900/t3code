import {
  CommandId,
  MessageId,
  resolveProjectProviderInstanceEnabled,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type ServerProvider,
  type ServerSettings as ServerSettingsConfig,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  type AccountPoolStrategy,
  codexCreditStatus,
  recordAccountCooldown,
  selectBestPooledInstance,
} from "./AccountPool.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt)
  )
    return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    if (!autoResume && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume,
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  if (
    !recovery.autoResume ||
    resetMs > nowMs ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

export function limitFailoverCommand(input: {
  readonly thread: ProjectionStore.ProjectionLimitRecoveryCandidate;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly strategy: AccountPoolStrategy;
  readonly nowMs: number;
  readonly cooldowns?: Map<string, number>;
}): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> | null {
  const { thread, nowMs } = input;
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.modelSelection ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  ) {
    return null;
  }
  const failedAt = DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt);
  if (nowMs - failedAt > MAX_OVERDUE_ARM_MS) return null;
  if (typeof thread.usageLimitResetAt === "string") {
    const resetMs = Date.parse(thread.usageLimitResetAt);
    if (!Number.isFinite(resetMs) || resetMs <= failedAt) {
      return null;
    }
  }
  recordAccountCooldown({
    instanceId: thread.modelSelection.instanceId,
    resetAtIso: thread.usageLimitResetAt,
    nowMs,
    ...(input.cooldowns === undefined ? {} : { cooldowns: input.cooldowns }),
  });
  const nextInstanceId = selectBestPooledInstance({
    providers: input.providers,
    requestedInstanceId: thread.modelSelection.instanceId,
    model: thread.modelSelection.model,
    strategy: input.strategy,
    nowMs,
    excludeInstanceIds: [thread.modelSelection.instanceId],
    ...(input.cooldowns === undefined ? {} : { cooldowns: input.cooldowns }),
    switchMargin: 0,
  });
  if (nextInstanceId === null) {
    return null;
  }
  const identity = `${thread.id}:${thread.latestRunId}:${nextInstanceId}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-failover:${identity}`),
    messageId: MessageId.make(`limit-failover:${identity}`),
    threadId: thread.id,
    modelSelection: {
      ...thread.modelSelection,
      instanceId: nextInstanceId,
    },
    usageLimitContinuationOfRunId: thread.latestRunId,
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  // Quota ticks are provider snapshot changes, not domain events; they wake the mid-turn switch.
  yield* forkParked(Stream.runForEach(providerRegistry.streamChanges, () => due.invalidate));

  const quotaSwitch = Effect.fn("UsageLimitRecoveryWorker.quotaSwitch")(function* (input: {
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly preferences: ServerSettingsConfig;
    readonly now: DateTime.Utc;
    readonly nowMs: number;
  }) {
    let acted = false;
    for (const provider of input.providers) {
      if (provider.driver !== "codex" || !exhaustedUsageWindow(provider, input.nowMs)) continue;
      const candidates = yield* projections.getQuotaSwitchCandidates({
        instanceId: provider.instanceId,
        now: input.now,
      });
      for (const candidate of candidates) {
        const model = candidate.modelSelection.model;
        // "credits" is the silent burn: the plan allowance is spent but Codex keeps answering.
        if (codexCreditStatus(provider, input.nowMs, model) !== "credits") continue;
        const enabledProviders = input.providers.filter((entry) =>
          resolveProjectProviderInstanceEnabled(
            input.preferences,
            candidate.projectId,
            entry.instanceId,
          ),
        );
        const nextInstanceId = selectBestPooledInstance({
          providers: enabledProviders,
          requestedInstanceId: provider.instanceId,
          model,
          strategy: input.preferences.accountPoolStrategy,
          nowMs: input.nowMs,
          excludeInstanceIds: [provider.instanceId],
          switchMargin: 0,
        });
        const next = enabledProviders.find((entry) => entry.instanceId === nextInstanceId);
        // Moving from one credits balance to another just burns a different account's money.
        if (
          nextInstanceId === null ||
          next === undefined ||
          codexCreditStatus(next, input.nowMs, model) !== "subscription"
        ) {
          continue;
        }
        const identity = `${candidate.threadId}:${candidate.runId}`;
        const terminal = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event: OrchestrationV2DomainEvent) =>
              event.type === "run.updated" &&
              event.threadId === candidate.threadId &&
              event.payload.id === candidate.runId &&
              (event.payload.status === "interrupted" ||
                event.payload.status === "failed" ||
                event.payload.status === "completed" ||
                event.payload.status === "cancelled"),
          ),
          Stream.take(1),
          Stream.runHead,
          Effect.forkScoped,
        );
        const interruptAccepted = yield* threads
          .dispatch({
            type: "run.interrupt",
            commandId: CommandId.make(`quota-switch-interrupt:${identity}`),
            threadId: candidate.threadId,
            runId: candidate.runId,
            reason:
              "The account's subscription quota ran out mid-turn; switching to another pool account.",
          })
          .pipe(
            Effect.as(true),
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.account-pool.quota-switch-interrupt-failed", {
                threadId: candidate.threadId,
                cause,
              }).pipe(Effect.as(false)),
            ),
          );
        if (!interruptAccepted) {
          yield* Fiber.interrupt(terminal);
          continue;
        }
        const settled = yield* Effect.timeoutOption(Fiber.join(terminal), "30 seconds");
        if (Option.isNone(settled)) {
          yield* Fiber.interrupt(terminal);
          continue;
        }
        const projection = yield* projections
          .getThreadProjection(candidate.threadId)
          .pipe(Effect.option);
        if (Option.isNone(projection)) continue;
        const thread = projection.value.thread;
        const run = projection.value.runs.find((entry) => entry.id === candidate.runId);
        // Only our own interrupt earns a continuation: a completed turn needs none, a failed
        // usage-limit turn belongs to the failover sweep, and a newer run supersedes this one.
        if (
          run?.status !== "interrupted" ||
          projection.value.runs.at(-1)?.id !== candidate.runId ||
          thread.archivedAt !== null ||
          thread.deletedAt !== null ||
          thread.settledOverride === "settled" ||
          projection.value.runtimeRequests.some((request) => request.status === "pending")
        ) {
          continue;
        }
        recordAccountCooldown({
          instanceId: provider.instanceId,
          resetAtIso: exhaustedUsageWindow(provider, input.nowMs, model)?.resetsAt ?? null,
          nowMs: input.nowMs,
        });
        const continuationIdentity = `quota-switch:${identity}:${nextInstanceId}`;
        const accepted = yield* threads
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(continuationIdentity),
            messageId: MessageId.make(continuationIdentity),
            threadId: candidate.threadId,
            modelSelection: { ...candidate.modelSelection, instanceId: nextInstanceId },
            text: "Continue where you left off.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(
            Effect.map((result) =>
              result.storedEvents.some(({ event }) => event.type === "run.created"),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.account-pool.quota-switch-failed", {
                threadId: candidate.threadId,
                cause,
              }).pipe(Effect.as(false)),
            ),
          );
        if (accepted) {
          acted = true;
          yield* Effect.logInfo("orchestration-v2.account-pool.quota-switch", {
            threadId: candidate.threadId,
            fromInstanceId: provider.instanceId,
            toInstanceId: nextInstanceId,
            model,
          });
        }
      }
    }
    return acted;
  });

  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
      failover: preferences.accountPoolEnabled,
    });
    const allProviders = preferences.accountPoolEnabled
      ? yield* providerRegistry.getProviders.pipe(Effect.orElseSucceed(() => []))
      : [];
    let acted = false;
    for (const thread of candidates) {
      if (preferences.accountPoolEnabled && allProviders.length > 0) {
        const enabledProviders = allProviders.filter((provider) =>
          resolveProjectProviderInstanceEnabled(
            preferences,
            thread.projectId ?? null,
            provider.instanceId,
          ),
        );
        const failover = limitFailoverCommand({
          thread,
          providers: enabledProviders,
          strategy: preferences.accountPoolStrategy,
          nowMs,
        });
        if (failover !== null) {
          const accepted = yield* threads.dispatch(failover).pipe(
            Effect.map((result) =>
              result.storedEvents.some(({ event }) => event.type === "run.created"),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.account-pool.failover-failed", {
                threadId: thread.id,
                cause,
              }).pipe(Effect.as(false)),
            ),
          );
          if (accepted) {
            acted = true;
            yield* Effect.logInfo("orchestration-v2.account-pool.failover", {
              threadId: thread.id,
              fromInstanceId: thread.modelSelection?.instanceId,
              toInstanceId: failover.modelSelection?.instanceId,
              model: failover.modelSelection?.model,
            });
            continue;
          }
        }
      }
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
      );
      if (command === null) continue;
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    if (preferences.accountPoolEnabled && allProviders.length > 0) {
      const switched = yield* quotaSwitch({ providers: allProviders, preferences, now, nowMs });
      acted = acted || switched;
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(readVersion, wakeAt ?? Infinity, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
