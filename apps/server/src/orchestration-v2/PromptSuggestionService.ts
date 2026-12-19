import {
  isDelegatedAppThread,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import type * as Orchestrator from "./Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { repeatsAttachmentPrompt } from "./Adapters/promptSuggestion.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as PromptSuggestions from "./PromptSuggestions.ts";

type TranscriptMessage = Pick<
  OrchestrationV2ConversationMessage,
  | "role"
  | "text"
  | "createdBy"
  | "attachments"
  | "notification"
  | "idleCompaction"
  | "workflowScript"
  | "scheduledTaskId"
>;
type RequestThread = Pick<OrchestrationV2AppThread, "deletedAt"> &
  Parameters<typeof isDelegatedAppThread>[0];

/** Their adapters emit `prompt_suggestion.updated` while no dedicated model is set. */
const PREDICTS_OWN_NEXT_PROMPT: ReadonlySet<string> = new Set(["codex", "claudeAgent"]);
const MAX_TRANSCRIPT_MESSAGES = 8;
const MAX_TRANSCRIPT_MESSAGE_CHARS = 1_500;
const MAX_SUGGESTION_CHARS = 200;
/** One entry per thread that completed a run; a restart loses them. */
const MAX_SAMPLED_THREADS = 256;

/** A long reply keeps its end, where it says what is left to do; a long request keeps its start. */
const clip = (text: string, keepEnd: boolean) => {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_TRANSCRIPT_MESSAGE_CHARS) return trimmed;
  return keepEnd
    ? `…${trimmed.slice(-MAX_TRANSCRIPT_MESSAGE_CHARS)}`
    : `${trimmed.slice(0, MAX_TRANSCRIPT_MESSAGE_CHARS)}…`;
};

/** The words the user typed. A message T3 or an agent sent in their place is not one. */
const userWords = (message: TranscriptMessage) =>
  message.role === "user" &&
  message.createdBy === "user" &&
  message.idleCompaction === undefined &&
  message.workflowScript !== true;

/** The request to a model that cannot see the thread, or null when the thread holds no exchange. */
function buildPromptSuggestionPrompt(messages: ReadonlyArray<TranscriptMessage>): string | null {
  const transcript = messages
    .filter(
      (message) => userWords(message) || (message.role === "assistant" && !message.notification),
    )
    .slice(-MAX_TRANSCRIPT_MESSAGES);
  if (!transcript.some(userWords) || !transcript.some((message) => message.role === "assistant")) {
    return null;
  }
  return [
    "Predict the next message the user will send in this conversation. Reply with only that message, written as the user would type it, in under 20 words. Do not use tools. If there is no clear next step, reply with nothing.",
    "",
    "<conversation>",
    ...transcript.map(
      (message) =>
        `<${message.role}>\n${clip(message.text, message.role === "assistant")}\n</${message.role}>`,
    ),
    "</conversation>",
  ].join("\n");
}

/** One line, without the quotes models like to add; empty when it cannot stand in as a prompt. */
export function normalizePromptSuggestion(raw: string): string {
  const line = raw.replace(/\s+/g, " ").trim();
  const text =
    line.length > 1 && line.startsWith('"') && line.endsWith('"') ? line.slice(1, -1) : line;
  return text.length === 0 || text.length > MAX_SUGGESTION_CHARS ? "" : text;
}

export interface PromptSuggestionRequestInput {
  readonly enabled: boolean;
  /** The model that predicts for every agent, or null for each thread's own. */
  readonly dedicated: ModelSelection | null;
  readonly thread: RequestThread | null;
  /** The driver of the thread's provider, when the registry lists it. */
  readonly driver: string | undefined;
  /** The thread's highest-ordinal run. */
  readonly latestRun: Pick<OrchestrationV2Run, "id" | "modelSelection"> | undefined;
  /** The message that started the completed run. */
  readonly sentMessage: TranscriptMessage | undefined;
  readonly recentMessages: ReadonlyArray<TranscriptMessage>;
  readonly runId: RunId;
}

/** The model to ask and what to send it, or null when nobody waits on a prediction. */
export function resolvePromptSuggestionRequest(
  input: PromptSuggestionRequestInput,
): { readonly modelSelection: ModelSelection; readonly prompt: string } | null {
  const { thread, latestRun, sentMessage } = input;
  // A deleted or delegated thread shares the account but has no one typing.
  if (
    input.enabled &&
    thread !== null &&
    thread.deletedAt === null &&
    !isDelegatedAppThread(thread)
  ) {
    // A message already queued, or a run already sent, leaves nobody waiting on this prediction.
    if (latestRun?.id === input.runId) {
      // A scheduled or agent-sent run has no one to predict for either.
      if (sentMessage !== undefined && userWords(sentMessage) && !sentMessage.scheduledTaskId) {
        // While each thread's own model predicts, an agent that does that itself needs no help.
        const predictsOwn =
          input.driver !== undefined && PREDICTS_OWN_NEXT_PROMPT.has(input.driver);
        const prompt =
          input.dedicated === null && predictsOwn
            ? null
            : buildPromptSuggestionPrompt(input.recentMessages);
        if (prompt !== null) {
          return {
            prompt,
            // The thread's model at its text-generation defaults, not the effort its turn ran with.
            modelSelection:
              input.dedicated ??
              createModelSelection(
                latestRun.modelSelection.instanceId,
                latestRun.modelSelection.model,
              ),
          };
        }
      }
    }
  }
  return null;
}

export const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;
  const suggestions = yield* PromptSuggestions.PromptSuggestions;
  // Each prediction starts a hidden agent, so threads that complete together take turns.
  const slots = yield* Semaphore.make(2);

  const sample = Effect.fn("PromptSuggestionService.sample")(
    function* (threadId: ThreadId, runId: RunId) {
      const current = yield* settings.getSettings;
      const thread = yield* projections.findThread(threadId);
      const [{ runs }, { messages: recent }] = yield* Effect.all([
        projections.getThreadRecords(threadId, ["runs"], { latestRunLimit: 1 }),
        projections.getThreadRecords(threadId, ["messages"], {
          messageRoles: ["user", "assistant"],
          recentMessageLimit: MAX_TRANSCRIPT_MESSAGES,
        }),
      ]);
      const [run] = runs;
      const { messages: sent } =
        run === undefined
          ? { messages: [] }
          : yield* projections.getThreadRecords(threadId, ["messages"], {
              messageIds: [run.userMessageId],
            });
      const providers = yield* providerRegistry.getProviders;
      const sentMessage = sent[0];
      const request = resolvePromptSuggestionRequest({
        enabled: current.promptSuggestionsEnabled,
        dedicated: current.promptSuggestionModelSelection,
        thread,
        runId,
        latestRun: run,
        sentMessage,
        recentMessages: recent,
        driver: providers.find((provider) => provider.instanceId === thread?.providerInstanceId)
          ?.driver,
      });
      if (request === null || sentMessage === undefined) return;
      // An empty directory: the thread is all the model needs, and it must not touch the checkout.
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-prompt-suggestion-" });
      const generated = yield* textGeneration.generatePromptSuggestion({
        cwd,
        prompt: request.prompt,
        modelSelection: request.modelSelection,
      });
      const suggestion = normalizePromptSuggestion(generated.suggestion);
      // Accepting a suggestion inserts only text, so one that repeats this message drops its attachments.
      if (
        suggestion.length === 0 ||
        repeatsAttachmentPrompt({ message: sentMessage }, suggestion)
      ) {
        return;
      }
      yield* suggestions.set(threadId, { runId, text: suggestion });
    },
    Semaphore.withPermit(slots),
    Effect.scoped,
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) => Effect.logDebug("prompt suggestion skipped", { cause }),
    ),
  );

  const start = Effect.fn("PromptSuggestionService.start")(function* (
    events: Orchestrator.OrchestratorV2Shape["streamDomainEvents"],
  ) {
    // Keyed by thread: a newer completed run replaces the prediction still running.
    const sampling = yield* FiberMap.make<ThreadId>();
    const sampled = new Map<ThreadId, RunId>();
    yield* forkParked(
      Stream.runForEach(events, (event) => {
        if (event.type === "run.created") {
          // A message was sent, so the prediction in flight is already late.
          return FiberMap.remove(sampling, event.threadId);
        }
        if (event.type !== "run.updated" || event.payload.status !== "completed")
          return Effect.void;
        const runId = event.payload.id;
        // A run is reported again when its turn-end capture commits; predict from each once.
        if (sampled.get(event.threadId) === runId) return Effect.void;
        sampled.delete(event.threadId);
        sampled.set(event.threadId, runId);
        for (const oldest of sampled.keys()) {
          if (sampled.size <= MAX_SAMPLED_THREADS) break;
          sampled.delete(oldest);
        }
        return FiberMap.run(sampling, event.threadId, sample(event.threadId, runId));
      }),
    );
  });
  return { start };
});
