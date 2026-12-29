import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2PromptSuggestion } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

export interface PromptSuggestionsShape {
  readonly set: (
    threadId: ThreadId,
    suggestion: NonNullable<OrchestrationV2PromptSuggestion>,
  ) => Effect.Effect<void>;
  /** The thread's suggestion, then each replacement. */
  readonly changes: (threadId: ThreadId) => Stream.Stream<OrchestrationV2PromptSuggestion>;
}

/** Each thread's predicted next prompt, in memory: a restart loses them. */
export class PromptSuggestions extends Context.Service<PromptSuggestions, PromptSuggestionsShape>()(
  "t3/orchestration-v2/PromptSuggestions",
) {}

/** Suggestions outlive their sessions, so keep only the most recently updated threads. */
const MAX_PROMPT_SUGGESTIONS = 256;

export const layer = Layer.effect(
  PromptSuggestions,
  Effect.gen(function* () {
    const store = yield* SubscriptionRef.make<
      ReadonlyMap<ThreadId, NonNullable<OrchestrationV2PromptSuggestion>>
    >(new Map());
    return PromptSuggestions.of({
      set: Effect.fn("PromptSuggestions.set")((threadId: ThreadId, suggestion) =>
        SubscriptionRef.update(store, (current) => {
          const next = new Map(current);
          next.delete(threadId);
          if (suggestion.text === "") return next;
          next.set(threadId, suggestion);
          for (const oldest of next.keys()) {
            if (next.size <= MAX_PROMPT_SUGGESTIONS) break;
            next.delete(oldest);
          }
          return next;
        }),
      ),
      changes: (threadId: ThreadId) =>
        SubscriptionRef.changes(store).pipe(
          Stream.map((suggestions) => suggestions.get(threadId) ?? null),
          Stream.changes,
        ),
    });
  }),
);
