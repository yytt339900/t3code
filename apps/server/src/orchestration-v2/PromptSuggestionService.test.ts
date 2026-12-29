import { assert, describe, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as PromptSuggestionService from "./PromptSuggestionService.ts";
import * as PromptSuggestions from "./PromptSuggestions.ts";

const zcode = ProviderInstanceId.make("zcode");
const runId = RunId.make("run-1");
const own: ModelSelection = {
  instanceId: zcode,
  model: "glm-5.4",
  options: [{ id: "reasoningEffort", value: "high" }],
};
const dedicated: ModelSelection = {
  instanceId: ProviderInstanceId.make("flash"),
  model: "flash-2",
};
type Message = Pick<
  OrchestrationV2ConversationMessage,
  "role" | "text" | "createdBy" | "attachments" | "scheduledTaskId"
>;
const asked: Message = {
  role: "user",
  text: "Fix the login bug",
  createdBy: "user",
  attachments: [],
};
const exchange: ReadonlyArray<Message> = [
  asked,
  { role: "assistant", text: "Fixed. The tests pass.", createdBy: "agent", attachments: [] },
];
type Case = Partial<Parameters<typeof PromptSuggestionService.resolvePromptSuggestionRequest>[0]>;
const rootThread = {
  deletedAt: null,
  lineage: {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: ThreadId.make("root"),
  },
};
const thread = (overrides: object) =>
  ({ ...rootThread, ...overrides }) as unknown as Case["thread"];
const request = (overrides: Case = {}) =>
  PromptSuggestionService.resolvePromptSuggestionRequest({
    enabled: true,
    dedicated: null,
    thread: rootThread,
    driver: "acpRegistry",
    latestRun: { id: runId, modelSelection: own },
    sentMessage: asked,
    recentMessages: exchange,
    runId,
    ...overrides,
  });

describe("resolvePromptSuggestionRequest", () => {
  it("asks the thread's own model without the effort its turn ran with", () => {
    const resolved = request();
    assert.deepEqual(resolved?.modelSelection, { instanceId: zcode, model: "glm-5.4" });
    assert.include(resolved?.prompt ?? "", "<user>\nFix the login bug\n</user>");
    assert.include(resolved?.prompt ?? "", "<assistant>\nFixed. The tests pass.\n</assistant>");
  });

  it("asks the dedicated model for any agent", () => {
    assert.deepEqual(request({ dedicated })?.modelSelection, dedicated);
    assert.deepEqual(request({ dedicated, driver: "codex" })?.modelSelection, dedicated);
  });

  it("keeps the triggering user message when a long turn emits more than 8 assistant messages", () => {
    const manyReplies: ReadonlyArray<Message> = Array.from({ length: 12 }, (_, index) => ({
      role: "assistant",
      text: `Progress update ${index + 1}`,
      createdBy: "agent",
      attachments: [],
    }));
    const resolved = request({ recentMessages: manyReplies, sentMessage: asked });
    assert.isNotNull(resolved);
    assert.include(resolved?.prompt ?? "", "<user>\nFix the login bug\n</user>");
    assert.include(resolved?.prompt ?? "", "<assistant>\nProgress update 12\n</assistant>");
    assert.notInclude(resolved?.prompt ?? "", "Progress update 1\n");
  });

  it("retains the latest real user message when more than 8 assistant replies and notifications follow it", () => {
    const manyReplies: ReadonlyArray<Message> = Array.from({ length: 12 }, (_, index) => ({
      role: "assistant",
      text: `Step ${index + 1}`,
      createdBy: "agent",
      attachments: [],
    }));
    const backgroundWakeup: Message = {
      role: "user",
      text: 'Background command "build" finished',
      createdBy: "agent",
      attachments: [],
    };
    const resolved = request({
      recentMessages: [
        asked,
        ...manyReplies,
        backgroundWakeup,
        { ...manyReplies[11]!, text: "Done." },
      ],
      sentMessage: asked,
    });
    assert.isNotNull(resolved);
    assert.include(resolved?.prompt ?? "", "<user>\nFix the login bug\n</user>");
    assert.include(resolved?.prompt ?? "", "<assistant>\nDone.\n</assistant>");
  });

  it.each([
    { agent: "codex", predicts: false },
    { agent: "claudeAgent", predicts: false },
    { agent: "acpRegistry", predicts: true },
    { agent: undefined, predicts: true },
  ])("predicts for $agent: $predicts", ({ agent, predicts }) => {
    assert.equal(request({ driver: agent }) !== null, predicts);
  });

  it.each([
    { why: "suggestions are off", overrides: { enabled: false } },
    { why: "the thread is gone", overrides: { thread: null } },
    { why: "the thread is deleted", overrides: { thread: thread({ deletedAt: "now" }) } },
    {
      why: "the thread is a subagent's",
      overrides: { thread: thread({ lineage: { relationshipToParent: "subagent" } }) },
    },
    { why: "the thread is delegated", overrides: { thread: thread({ delegatedFrom: {} }) } },
    {
      why: "a newer run exists",
      overrides: { latestRun: { id: RunId.make("run-2"), modelSelection: own } },
    },
    { why: "the run's message is gone", overrides: { sentMessage: undefined } },
    { why: "an agent sent the run", overrides: { sentMessage: { ...asked, createdBy: "agent" } } },
    {
      why: "a schedule sent the run",
      overrides: { sentMessage: { ...asked, scheduledTaskId: "task" } },
    },
    { why: "the thread holds no reply", overrides: { recentMessages: [asked] } },
  ])("asks nobody when $why", ({ overrides }) => {
    assert.isNull(request(overrides as Case));
  });
});

describe("normalizePromptSuggestion", () => {
  it("keeps one line and drops the quotes models add", () => {
    assert.equal(
      PromptSuggestionService.normalizePromptSuggestion('"Run the\n tests"'),
      "Run the tests",
    );
  });

  it.each(["", "   ", "x".repeat(201)])("drops %j", (raw) => {
    assert.equal(PromptSuggestionService.normalizePromptSuggestion(raw), "");
  });
});

it.effect("a completed run is predicted once and stored for that run", () =>
  Effect.gen(function* () {
    const threadA = ThreadId.make("thread-a");
    const threadD = ThreadId.make("thread-d");
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent, never>();
    const calls = yield* Queue.unbounded<{
      readonly prompt: string;
      readonly modelSelection: ModelSelection;
      readonly finish: Deferred.Deferred<void>;
    }>();
    const stored = yield* Queue.unbounded<{
      readonly runId: RunId;
      readonly text: string;
    } | null>();
    const models = new Map([
      [threadA, "model-a"],
      [threadD, "model-d"],
    ]);
    const completed = (threadId: ThreadId): OrchestrationV2DomainEvent =>
      ({ type: "run.updated", threadId, payload: { id: runId, status: "completed" } }) as never;
    // oxlint-disable t3code/no-mock-soup-in-tests -- server.ts starts this worker beside the orchestrator, outside the story graph.
    const dependencies = Layer.mergeAll(
      PromptSuggestions.layer,
      Layer.mock(ServerSettings.ServerSettingsService)({
        getSettings: Effect.succeed({
          promptSuggestionsEnabled: true,
          promptSuggestionModelSelection: null,
        } as never),
      }),
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([{ instanceId: zcode, driver: "acpRegistry" }] as never),
      }),
      NodeFileSystem.layer,
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        findThread: () =>
          Effect.succeed({
            ...rootThread,
            providerInstanceId: zcode,
            projectId: ProjectId.make("project"),
          } as unknown as OrchestrationV2AppThread),
        getThreadRecords: (threadId, fields, filter) =>
          Effect.succeed(
            ((fields as ReadonlyArray<string>).includes("runs")
              ? {
                  runs: [
                    {
                      id: runId,
                      userMessageId: "message-user",
                      modelSelection: {
                        instanceId: zcode,
                        model: models.get(threadId),
                        options: [{ id: "reasoningEffort", value: "high" }],
                      },
                    },
                  ],
                }
              : filter?.messageIds
                ? { messages: [asked] }
                : { messages: exchange }) as never,
          ),
      }),
      Layer.mock(TextGeneration.TextGeneration)({
        generatePromptSuggestion: (input) =>
          Effect.gen(function* () {
            const finish = yield* Deferred.make<void>();
            yield* Queue.offer(calls, { ...input, finish });
            yield* Deferred.await(finish);
            return { suggestion: '"Run the tests"' };
          }),
      }),
    );
    // oxlint-enable t3code/no-mock-soup-in-tests
    yield* Effect.gen(function* () {
      const service = yield* PromptSuggestionService.make;
      const suggestions = yield* PromptSuggestions.PromptSuggestions;
      yield* Effect.forkScoped(
        Stream.runForEach(suggestions.changes(threadA), (suggestion) =>
          Queue.offer(stored, suggestion),
        ),
      );
      yield* service.start(Stream.fromQueue(events));
      assert.isNull(yield* Queue.take(stored));
      yield* Queue.offer(events, completed(threadA));
      const first = yield* Queue.take(calls);
      assert.deepEqual(first.modelSelection, { instanceId: zcode, model: "model-a" });
      // A run is reported again when its checkpoint commits. The blocked sample and a repeat of
      // it would hold both slots, so the other thread's request can only arrive once it is dropped.
      yield* Queue.offer(events, completed(threadA));
      yield* Queue.offer(events, completed(threadD));
      const second = yield* Queue.take(calls);
      assert.equal(second.modelSelection.model, "model-d");
      yield* Deferred.succeed(first.finish, undefined);
      yield* Deferred.succeed(second.finish, undefined);
      assert.deepEqual(yield* Queue.take(stored), { runId, text: "Run the tests" });
    }).pipe(Effect.provide(dependencies));
  }),
);

it.effect("a request predicts for a stopped Codex run even when the automatic one would not", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread-codex");
    const codex = ProviderInstanceId.make("codex");
    let status = "running";
    const prompts: Array<string> = [];
    // oxlint-disable t3code/no-mock-soup-in-tests -- server.ts builds this service beside the orchestrator, outside the story graph.
    const dependencies = Layer.mergeAll(
      PromptSuggestions.layer,
      Layer.mock(ServerSettings.ServerSettingsService)({
        getSettings: Effect.succeed({ promptSuggestionModelSelection: null } as never),
      }),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      NodeFileSystem.layer,
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        findThread: () => Effect.succeed(rootThread as unknown as OrchestrationV2AppThread),
        getThreadRecords: (_threadId, fields, filter) =>
          Effect.succeed(
            ((fields as ReadonlyArray<string>).includes("runs")
              ? {
                  runs: [
                    {
                      id: runId,
                      ordinal: 1,
                      status,
                      startedAt: "2026-01-01T00:00:00.000Z",
                      userMessageId: "message-user",
                      modelSelection: { instanceId: codex, model: "luna" },
                    },
                  ],
                }
              : { messages: filter?.messageIds ? [asked] : exchange }) as never,
          ),
      }),
      Layer.mock(TextGeneration.TextGeneration)({
        generatePromptSuggestion: ({ prompt }) => {
          prompts.push(prompt);
          return Effect.succeed({ suggestion: "Run the tests" });
        },
      }),
    );
    // oxlint-enable t3code/no-mock-soup-in-tests
    yield* Effect.gen(function* () {
      const service = yield* PromptSuggestionService.make;
      const refused = yield* Effect.flip(service.request(threadId));
      assert.equal(refused.detail, "Wait for the current turn to finish.");
      status = "interrupted";
      assert.deepEqual(yield* service.request(threadId), { runId, text: "Run the tests" });
      assert.lengthOf(prompts, 1);
      const suggestions = yield* PromptSuggestions.PromptSuggestions;
      const [stored] = yield* suggestions.changes(threadId).pipe(Stream.take(1), Stream.runCollect);
      assert.deepEqual(stored, { runId, text: "Run the tests" });
    }).pipe(Effect.provide(dependencies));
  }),
);

it.effect(
  "a request still succeeds after background-command runs push the last user prompt past 8 messages",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-bg-wakeups");
      const claude = ProviderInstanceId.make("claude-team1");
      const backgroundWakeup: Message = {
        role: "user",
        text: 'Background command "rebuild" finished',
        createdBy: "agent",
        attachments: [],
      };
      const manyReplies: ReadonlyArray<Message> = Array.from({ length: 12 }, (_, index) => ({
        role: "assistant",
        text: `Progress update ${index + 1}`,
        createdBy: "agent",
        attachments: [],
      }));
      const prompts: Array<string> = [];
      // oxlint-disable t3code/no-mock-soup-in-tests -- server.ts builds this service beside the orchestrator, outside the story graph.
      const dependencies = Layer.mergeAll(
        PromptSuggestions.layer,
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({ promptSuggestionModelSelection: null } as never),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        NodeFileSystem.layer,
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          findThread: () => Effect.succeed(rootThread as unknown as OrchestrationV2AppThread),
          getThreadRecords: (_threadId, fields, filter) =>
            Effect.succeed(
              ((fields as ReadonlyArray<string>).includes("runs")
                ? {
                    runs: [
                      {
                        id: runId,
                        ordinal: 18,
                        status: "completed",
                        startedAt: "2026-01-01T00:00:00.000Z",
                        userMessageId: "message-bg-notification",
                        modelSelection: { instanceId: claude, model: "claude-opus-5-6" },
                      },
                    ],
                  }
                : filter?.messageIds
                  ? { messages: [backgroundWakeup] }
                  : filter?.messageRoles?.length === 1 && filter.messageRoles[0] === "user"
                    ? { messages: [asked, backgroundWakeup] }
                    : {
                        messages: [
                          ...manyReplies,
                          backgroundWakeup,
                          { ...manyReplies[11]!, text: "Final summary." },
                        ],
                      }) as never,
            ),
        }),
        Layer.mock(TextGeneration.TextGeneration)({
          generatePromptSuggestion: ({ prompt }) => {
            prompts.push(prompt);
            return Effect.succeed({ suggestion: "Ship it" });
          },
        }),
      );
      // oxlint-enable t3code/no-mock-soup-in-tests
      yield* Effect.gen(function* () {
        const service = yield* PromptSuggestionService.make;
        assert.deepEqual(yield* service.request(threadId), { runId, text: "Ship it" });
        assert.lengthOf(prompts, 1);
        assert.include(prompts[0]!, "<user>\nFix the login bug\n</user>");
        assert.include(prompts[0]!, "<assistant>\nFinal summary.\n</assistant>");
      }).pipe(Effect.provide(dependencies));
    }),
);
