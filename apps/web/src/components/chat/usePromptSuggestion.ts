import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { useMessages } from "gt-react";
import { useState, useSyncExternalStore } from "react";

import type { Thread } from "../../types";
import { useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { offeredPromptSuggestion } from "@t3tools/client-runtime/state/thread-activity-announcement";

// Dismissed suggestions, keyed by environment and run, shared by every mounted composer and kept
// across remounts. Run ids derive from thread ids, which can repeat across environments.
let dismissedKeys: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const writeDismissed = (next: ReadonlySet<string>) => {
  dismissedKeys = next;
  for (const listener of listeners) listener();
};
const subscribeDismissed = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const readDismissed = () => dismissedKeys;
const dismissKey = (environmentId: EnvironmentId, runId: RunId) => `${environmentId}\u0000${runId}`;

/**
 * The suggestion to insert when Tab or the hint accepts it. The hint unmounts a render after
 * typing starts, so a late accept must not prepend the suggestion to a draft that has text.
 */
export function promptSuggestionToAccept(suggestion: string | null, draft: string): string | null {
  return draft.length === 0 ? suggestion : null;
}

type PromptSuggestionRequestOutcome =
  | { readonly status: "suggested" }
  | { readonly status: "empty" }
  | { readonly status: "failed"; readonly error: string };

/**
 * The provider's predicted next prompt, while the run that produced it is the thread's latest
 * and Escape has not dismissed it.
 */
export function usePromptSuggestion(
  environmentId: EnvironmentId,
  thread: Thread | undefined,
  runs: ReadonlyArray<OrchestrationV2Run>,
): {
  readonly suggestion: string | null;
  readonly dismiss: () => void;
  /** The thread has a turn to follow, and its server can predict on request. */
  readonly canRequest: boolean;
  readonly requesting: boolean;
  /** Null when there is nothing to report. */
  readonly request: () => Promise<PromptSuggestionRequestOutcome | null>;
} {
  // Older servers decode the missing setting as false, so true also proves the method exists.
  const serverConfig = useServerConfigs().get(environmentId);
  const enabled = serverConfig?.settings.promptSuggestionsEnabled === true;
  const permitted = useAtomValue(
    orchestrationEnvironment.v2.requestPromptSuggestion.permissionAtom(environmentId),
  );
  const requestSuggestion = useAtomCommand(orchestrationEnvironment.v2.requestPromptSuggestion, {
    reportFailure: false,
  });
  // Keyed by thread: the composer stays mounted while the user moves between threads.
  const [requestingKeys, setRequestingKeys] = useState<ReadonlySet<string>>(new Set());
  const threadKey = thread === undefined ? null : `${environmentId}\u0000${thread.id}`;
  const canRequest =
    enabled &&
    permitted &&
    serverConfig.environment.capabilities.promptSuggestionRequest === true &&
    thread?.latestRun != null;
  const { data } = useEnvironmentQuery(
    // A local draft has no run, and so no suggestion, until its first send.
    enabled && thread?.latestRun
      ? orchestrationEnvironment.v2.promptSuggestion({
          environmentId,
          input: { threadId: thread.id },
        })
      : null,
  );
  const m = useMessages();
  const dismissed = useSyncExternalStore(subscribeDismissed, readDismissed);
  const offered = offeredPromptSuggestion(data, thread?.latestRun, runs);
  return {
    suggestion:
      offered && !dismissed.has(dismissKey(environmentId, offered.runId)) ? offered.text : null,
    dismiss: () => {
      if (offered === null) return;
      writeDismissed(new Set(dismissedKeys).add(dismissKey(environmentId, offered.runId)));
    },
    canRequest,
    requesting: threadKey !== null && requestingKeys.has(threadKey),
    request: async () => {
      if (thread === undefined || threadKey === null || requestingKeys.has(threadKey)) return null;
      setRequestingKeys((keys) => new Set(keys).add(threadKey));
      const result = await requestSuggestion({ environmentId, input: { threadId: thread.id } });
      setRequestingKeys((keys) => new Set([...keys].filter((key) => key !== threadKey)));
      if (result._tag === "Failure") {
        return isAtomCommandInterrupted(result)
          ? null
          : { status: "failed", error: formatEnvironmentQueryError(result.cause, m) };
      }
      if (result.value === null) return { status: "empty" };
      // Asking again brings back a suggestion Escape hid.
      const key = dismissKey(environmentId, result.value.runId);
      writeDismissed(new Set([...dismissedKeys].filter((dismissedKey) => dismissedKey !== key)));
      return { status: "suggested" };
    },
  };
}
