import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isWebUrl } from "@t3tools/shared/url";
import { useGT, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { readProviderAuthCallbackMode } from "./providerSignInRouting";

const QUIET_COMMANDS = { reportFailure: false, reportDefect: false } as const;

/**
 * Drives an in-place browser OAuth sign-in flow from compact surfaces (banners, provider rows,
 * usage cards) while falling back to provider settings when a provider needs terminal,
 * credential, or consent steps that do not fit inline.
 */
export function useInlineProviderAuth({
  environmentId,
  instanceId,
  fallbackOnCallback = false,
  onFallbackToSettings,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly fallbackOnCallback?: boolean;
  readonly onFallbackToSettings?: (() => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const target = { environmentId, input: { instanceId } };
  const query = useEnvironmentQuery(serverEnvironment.providerAuthState(target), messages);
  const startAuth = useAtomCommand(serverEnvironment.startProviderAuth, QUIET_COMMANDS);
  const completeAuth = useAtomCommand(serverEnvironment.completeProviderAuth, QUIET_COMMANDS);
  const cancelAuth = useAtomCommand(serverEnvironment.cancelProviderAuth, QUIET_COMMANDS);
  const [requestedFlowId, setRequestedFlowId] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const openedFlowRef = useRef<string | null>(null);
  const redirectedFlowRef = useRef<string | null>(null);

  const auth = query.data;
  const interaction = auth?.interaction;
  const active =
    auth?.phase === "starting" || auth?.phase === "waiting" || auth?.phase === "verifying";
  const url =
    interaction?.type === "browser" || interaction?.type === "deviceCode"
      ? interaction.url
      : auth?.authorizationUrl;
  const acceptsCallback =
    url !== undefined && (interaction?.type === "browser" ? interaction.acceptsCallback : false);
  const needsSettingsInteraction =
    interaction != null &&
    (interaction.type !== "browser" ||
      interaction.requiresConsent ||
      (fallbackOnCallback && interaction.acceptsCallback));

  async function runCommand<A, E>(
    command: () => Promise<AtomCommandResult<A, E>>,
  ): Promise<AtomCommandResult<A, E> | null> {
    if (pendingRef.current) return null;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const settled = await settlePromise(command);
    pendingRef.current = false;
    setPending(false);
    if (settled._tag === "Failure") {
      setError(gt`Provider sign-in failed. Try again.`);
      return null;
    }
    const result = settled.value;
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (thrownErrorMessage(failure, messages) ?? failure.message)
          : gt`Provider sign-in failed. Try again.`,
      );
    }
    return result;
  }

  async function openBrowser() {
    if (!url) return;
    if (!isWebUrl(url)) {
      setError(gt`This sign-in link is not a web address, so it was not opened.`);
      return;
    }
    const settled = await settlePromise(() => ensureLocalApi().shell.openExternal(url));
    if (settled._tag === "Failure") {
      setError(gt`Could not open the sign-in page. Open provider settings to copy the link.`);
      return;
    }
    setError(null);
  }

  async function start() {
    if (!canManageProviders) return false;
    const result = await runCommand(() =>
      startAuth({
        environmentId,
        input: {
          instanceId,
          callbackMode: readProviderAuthCallbackMode(environmentId),
        },
      }),
    );
    if (result?._tag === "Success") {
      setRequestedFlowId(result.value.flowId);
      return true;
    }
    return false;
  }

  async function cancel() {
    if (!auth?.flowId) return false;
    const result = await runCommand(() =>
      cancelAuth({ environmentId, input: { instanceId, flowId: auth.flowId! } }),
    );
    if (result?._tag === "Success") {
      setRequestedFlowId(null);
      return true;
    }
    return false;
  }

  async function submitCallback(callbackUrl: string) {
    const trimmed = callbackUrl.trim();
    if (!auth?.flowId || trimmed.length === 0) return false;
    const result = await runCommand(() =>
      completeAuth({
        environmentId,
        input: { instanceId, flowId: auth.flowId!, callbackUrl: trimmed },
      }),
    );
    return result?._tag === "Success";
  }

  const readyBrowserFlow =
    requestedFlowId !== null &&
    auth?.flowId === requestedFlowId &&
    interaction?.type === "browser" &&
    !interaction.requiresConsent &&
    url !== undefined
      ? requestedFlowId
      : null;
  const fallbackFlow =
    requestedFlowId !== null && auth?.flowId === requestedFlowId && needsSettingsInteraction
      ? requestedFlowId
      : null;

  const handleFlowProgress = useEffectEvent(
    (browserFlow: string | null, settingsFlow: string | null) => {
      if (settingsFlow !== null && redirectedFlowRef.current !== settingsFlow) {
        redirectedFlowRef.current = settingsFlow;
        onFallbackToSettings?.();
        return;
      }
      if (browserFlow !== null && openedFlowRef.current !== browserFlow) {
        openedFlowRef.current = browserFlow;
        void openBrowser();
      }
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the external browser or redirects to settings once per requested auth flow
  useEffect(() => {
    handleFlowProgress(readyBrowserFlow, fallbackFlow);
  }, [readyBrowserFlow, fallbackFlow]);

  const errorMessage = error ?? (auth?.phase === "failed" ? (auth.message ?? null) : null);

  return {
    auth,
    active,
    pending,
    canManageProviders,
    url: url ?? null,
    acceptsCallback,
    error: errorMessage,
    start,
    cancel,
    openBrowser,
    submitCallback,
  };
}
