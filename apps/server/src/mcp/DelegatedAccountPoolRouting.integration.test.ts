import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderTurn,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const main = ProviderInstanceId.make("claudeAgent");
const model = "claude-test";
const pooled = (instanceId: string): ProviderInstanceId => ProviderInstanceId.make(instanceId);
const accounts = [main, pooled("claude-team1"), pooled("claude-team2")];

const makeAdapter = (
  instanceId: ProviderInstanceId,
  cwd: string,
  endTurn?: Deferred.Deferred<void>,
  onStart?: (turn: ProviderAdapter.ProviderAdapterTurnInput) => void,
) => {
  const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        let runningTurn: OrchestrationV2ProviderTurn | null = null;
        let runningRunOrdinal = 1;
        let endTurnArmed = endTurn !== undefined;
        const endRunningTurn = (promptDropped = false) =>
          Effect.gen(function* () {
            if (runningTurn === null) return;
            const completedAt = yield* DateTime.now;
            const dropped = promptDropped ? { promptDropped: true as const } : {};
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: { ...runningTurn, status: "interrupted", completedAt, ...dropped },
            });
            yield* Queue.offer(events, {
              type: "turn.terminal",
              driver,
              providerThreadId: runningTurn.providerThreadId,
              providerTurnId: runningTurn.id,
              runOrdinal: runningRunOrdinal,
              status: "interrupted",
              failure: null,
              threadDisposition: "reusable",
              ...dropped,
            });
            runningTurn = null;
          });
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model,
            capabilities: ClaudeProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver,
                nativeId: `native:${threadId}`,
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Effect.gen(function* () {
              onStart?.(turn);
              runningTurn = {
                id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: null,
                ordinal: turn.providerTurnOrdinal,
                status: "running",
                startedAt: yield* DateTime.now,
                completedAt: null,
              };
              runningRunOrdinal = turn.runOrdinal;
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: runningTurn,
              });
              if (endTurn !== undefined && endTurnArmed) {
                endTurnArmed = false;
                yield* Deferred.await(endTurn);
                // A dropped prompt makes the interrupted run "missed": its items, including
                // the subagent it delegated, must ride the retry's delta handoff.
                yield* endRunningTurn(true);
              }
            }),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => endRunningTurn(),
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
  return adapter;
};

const snapshot = (instanceId: ProviderInstanceId, usedPercent: number): ServerProvider => ({
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: IsoDateTime.make("2026-12-10T00:00:00.000Z"),
  models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  usageLimits: {
    checkedAt: IsoDateTime.make("2026-12-10T00:00:00.000Z"),
    windows: [{ id: "five_hour", kind: "session", label: "5-hour", usedPercent }],
  },
});

const makeLayer = (
  cwd: string,
  endParentTurn?: Deferred.Deferred<void>,
  options?: {
    readonly busyPeer?: boolean;
    readonly onStart?: (turn: ProviderAdapter.ProviderAdapterTurnInput) => void;
  },
) => {
  const layerAdapters = ProviderAdapterRegistry.layerFromAdapters(
    accounts.map((instanceId) =>
      makeAdapter(
        instanceId,
        cwd,
        instanceId === main ? endParentTurn : undefined,
        options?.onStart,
      ),
    ),
  );
  // A project enables only the default "claudeAgent" until settings list the other accounts.
  const accountSettings = {
    accountPoolEnabled: true,
    providerInstances: {
      [pooled("claude-team1")]: { driver, enabled: true },
      [pooled("claude-team2")]: { driver, enabled: true },
    },
  };
  const settings = ServerSettings.layerTest(accountSettings);
  const databaseLayer = SqlitePersistence.layerMemory;
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "delegated-account-pool-routing" },
    layerAdapters,
    { databaseLayer, runEffectWorker: false, settings: accountSettings },
  );
  const layerOrchestration = Layer.merge(
    layerOrchestrator,
    ThreadManagementService.layer.pipe(
      Layer.provide(layerOrchestrator),
      Layer.provide(settings),
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(databaseLayer))),
    ),
  );
  return OrchestratorMcpService.layer.pipe(
    Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provideMerge(layerOrchestration),
    Layer.provide(
      Layer.mergeAll(
        layerAdapters,
        databaseLayer,
        ServerConfig.layerTest(cwd, { prefix: "t3-delegated-pool-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(
            accounts.map((id) =>
              snapshot(id, options?.busyPeer && id === pooled("claude-team1") ? 80 : 20),
            ),
          ),
        }),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        settings,
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  );
};

const parentThreadId = ThreadId.make("thread:delegated-pool-parent");
const projectId = ProjectId.make("project:delegated-pool-routing");

const startParent = (cwd: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const parentRunning = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event: OrchestrationV2DomainEvent) =>
          event.type === "provider-turn.updated" &&
          event.payload.status === "running" &&
          event.threadId === parentThreadId,
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create-parent"),
      threadId: parentThreadId,
      projectId,
      title: "Parent",
      modelSelection: { instanceId: main, model },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("start-parent"),
      threadId: parentThreadId,
      messageId: MessageId.make("message:start-parent"),
      text: "Fan out",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.drain();
    yield* Fiber.join(parentRunning);
    return orchestrator;
  });

const caller: McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:delegated-pool-routing"),
  requestNamespace: "provider-session:delegated-pool-routing",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session:delegated-pool-routing",
    providerInstanceId: main,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const routesOf = (orchestrator: Orchestrator.OrchestratorV2Shape) =>
  Effect.map(orchestrator.getThreadProjection(parentThreadId), (projection) =>
    Object.fromEntries(projection.subagents.map((task) => [task.prompt, task.providerInstanceId])),
  );

it.effect("a delegated task that names no account spreads its parent's fan-out over the pool", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("delegated-account-pool-routing");
    const started: ProviderAdapter.ProviderAdapterTurnInput[] = [];
    yield* Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const orchestrator = yield* startParent(cwd);
      assert.equal(started[0]?.runtimePolicy.pooledSubagents, true);
      for (const task of ["First", "Second", "Third"]) {
        yield* service.delegateTask(caller, { task, mode: "async" });
      }

      // The parent's own run weighs on its account, so the first child goes elsewhere.
      assert.deepEqual(yield* routesOf(orchestrator), {
        First: pooled("claude-team1"),
        Second: pooled("claude-team2"),
        Third: main,
      });
    }).pipe(Effect.provide(makeLayer(cwd, undefined, { onStart: (turn) => started.push(turn) })));
  }),
);

it.effect("a delegated task that names an account keeps it", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("delegated-account-pool-routing");
    yield* Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const orchestrator = yield* startParent(cwd);
      for (const task of ["First", "Second"]) {
        yield* service.delegateTask(caller, {
          task,
          mode: "async",
          target: { providerInstanceId: pooled("claude-team1") },
        });
      }

      assert.deepEqual(yield* routesOf(orchestrator), {
        First: pooled("claude-team1"),
        Second: pooled("claude-team1"),
      });
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      for (const child of parent.subagents) {
        const projection = yield* orchestrator.getThreadProjection(child.childThreadId!);
        assert.equal(projection.runs[0]?.providerInstanceId, pooled("claude-team1"));
      }
    }).pipe(Effect.provide(makeLayer(cwd, undefined, { busyPeer: true })));
  }),
);

it.effect("a retry on the same account hands over the subagents the missed run left behind", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("delegated-account-pool-routing");
    const endParentTurn = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const parentRunning = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event: OrchestrationV2DomainEvent) =>
            event.type === "provider-turn.updated" &&
            event.threadId === parentThreadId &&
            event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-parent"),
        threadId: parentThreadId,
        projectId,
        createdBy: "user",
        creationSource: "web",
        title: "Delegated account pool routing",
        modelSelection: { instanceId: main, model },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-parent"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:start-parent"),
        text: "Start",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      // The held turn blocks its effect; drain runs forked so the test can signal it.
      const draining = yield* Effect.forkScoped(worker.drain());
      yield* Fiber.join(parentRunning);
      yield* service.delegateTask(caller, { task: "Probe the missed run", mode: "async" });
      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;
      const interrupted = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event: OrchestrationV2DomainEvent) =>
            event.type === "run.updated" &&
            event.threadId === parentThreadId &&
            event.payload.id === parentRun.id &&
            event.payload.status === "interrupted",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* Deferred.succeed(endParentTurn, undefined);
      yield* Fiber.join(interrupted);
      yield* Fiber.join(draining);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("retry-parent"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:retry-parent"),
        text: "Continue",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      const projection = yield* orchestrator.getThreadProjection(parentThreadId);
      const retryRun = projection.runs.at(-1)!;
      const handoff = projection.contextHandoffs.find(
        (candidate) => candidate.targetRunId === retryRun.id,
      );
      assert.equal(handoff?.strategy, "delta_since_target_last_seen");
      const historyText = (handoff?.history?.messages ?? [])
        .map((message) => message.text)
        .join("\n");
      assert.include(historyText, "Subagent: Probe the missed run");
      assert.include(historyText, "Task: Probe the missed run");
    }).pipe(Effect.provide(makeLayer(cwd, endParentTurn)));
  }),
);
