import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useGT, useMessages } from "gt-react";
import { ArrowUpCircleIcon, InfoIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { formatProviderAuthExpiryShort, getProviderAuthExpiry } from "./providerAuthExpiry";
import {
  type ProjectOverrideControl,
  providerInstanceView,
  ProviderTitleIcon,
} from "./ProviderInstanceParts";
import { useInlineProviderAuth } from "./useInlineProviderAuth";

/** A link can open a provider whose row is scrolled out of the list. Leaves the page where it is. */
function scrollIntoList(row: HTMLElement | null) {
  const list = row?.closest<HTMLElement>("[data-slot=scroll-area-viewport]");
  if (!row || !list) return;
  const bounds = list.getBoundingClientRect();
  const { left, right, top, bottom } = row.getBoundingClientRect();
  if (left < bounds.left || right > bounds.right) list.scrollLeft += left - bounds.left - 24;
  if (top < bounds.top || bottom > bounds.bottom) list.scrollTop += top - bounds.top - 24;
}

const DOT_CLASS_NAMES = {
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-destructive",
  muted: "bg-muted-foreground/50",
} as const;

/** Signs in from the list. Steps that don't fit here open the provider's page instead. */
function QuickSignInButton({
  environmentId,
  instanceId,
  providerName,
  renews,
  onSelect,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly providerName: string;
  readonly renews: boolean;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  const auth = useInlineProviderAuth({
    environmentId,
    instanceId,
    fallbackOnCallback: true,
    onFallbackToSettings: onSelect,
  });
  if (!auth.canManageProviders) return null;
  return (
    <Button
      size="xs"
      variant="outline"
      className="me-2 shrink-0"
      disabled={auth.pending || (auth.active && !auth.url)}
      aria-label={
        renews
          ? gt`Renew sign-in for ${{ provider: providerName }}`
          : gt`Sign in to ${{ provider: providerName }}`
      }
      onClick={() => void (auth.active ? auth.openBrowser() : auth.start())}
    >
      {auth.active
        ? auth.url
          ? gt`Open browser`
          : gt`Signing in…`
        : renews
          ? gt`Renew`
          : gt`Sign in`}
    </Button>
  );
}

/** A provider beside the open one: its version, and whether it is signed in and working. */
export function ProviderInstanceRow({
  environmentId,
  instanceId,
  readOnly,
  instance,
  provider,
  projectOverride,
  isUpdateDispatching,
  selected,
  onSelect,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly readOnly: boolean;
  readonly instance: ProviderInstanceConfig;
  readonly provider: ServerProvider | undefined;
  readonly projectOverride: Pick<ProjectOverrideControl, "effectiveEnabled" | "mixed"> | undefined;
  readonly isUpdateDispatching: boolean;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const m = useMessages();
  const [mountedNow] = useState(() => Date.now());
  const { name, enabled, tone, summary, version, versionLabel, hasCompatibilityWarning } =
    providerInstanceView({ instance, provider, projectOverride, isUpdateDispatching }, m);
  const checkedAtMs = provider ? Date.parse(provider.checkedAt) : Number.NaN;
  const referenceNow = Number.isFinite(checkedAtMs)
    ? Math.max(mountedNow, checkedAtMs)
    : mountedNow;
  const authExpiry = enabled ? getProviderAuthExpiry(provider?.auth, referenceNow) : null;
  const isAuthExpiringSoon = Boolean(authExpiry?.isExpiringSoon);
  const authExpiryShort =
    authExpiry && isAuthExpiringSoon ? formatProviderAuthExpiryShort(authExpiry, m) : null;
  const effectiveTone = tone === "success" && isAuthExpiringSoon ? "warning" : tone;
  const offersSignIn =
    !readOnly &&
    enabled &&
    provider?.installed === true &&
    provider.setup?.canAuthenticate === true &&
    (provider.auth.status === "unauthenticated" || isAuthExpiringSoon);
  // Next to a green dot, the plan alone says it is signed in.
  const plan = version.progress === null ? summary.account : undefined;
  const versionWarning = version.problem !== null || hasCompatibilityWarning;
  const versionNotice = version.problem ?? version.advisory?.title;
  const VersionIcon =
    version.problem === null && version.advisory?.checkFailed ? InfoIcon : ArrowUpCircleIcon;

  return (
    <div
      ref={selected ? scrollIntoList : undefined}
      className={cn(
        "flex w-56 shrink-0 items-center rounded-lg transition-colors @min-[48rem]/providers:w-full",
        selected
          ? "bg-foreground/[0.08] forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
          : "hover:bg-foreground/[0.04]",
      )}
    >
      <button
        type="button"
        aria-current={selected ? "true" : undefined}
        onClick={onSelect}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {/* As wide as an icon with its initials badge, so every name starts at the same place. */}
        <span className={cn("flex w-8 shrink-0 justify-center", !enabled && "opacity-50")}>
          <ProviderTitleIcon instance={instance} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span
              dir="auto"
              className={cn(
                "min-w-0 truncate text-sm font-medium",
                enabled ? "text-foreground" : "text-muted-foreground",
              )}
            >
              {name}
            </span>
            {/* Beside the button, two accounts' names would be cut to the same few letters. */}
            {versionLabel && !offersSignIn ? (
              <span className="max-w-24 shrink-0 truncate text-xs text-muted-foreground tabular-nums">
                {versionLabel}
              </span>
            ) : null}
            {versionNotice ? (
              <>
                <VersionIcon
                  aria-hidden
                  className={cn(
                    "size-3.5 shrink-0 self-center",
                    versionWarning ? "text-warning" : "text-muted-foreground",
                  )}
                />
                <span className="sr-only">{versionNotice}</span>
              </>
            ) : null}
          </span>
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span
              aria-hidden
              className={cn("size-1.5 shrink-0 rounded-full", DOT_CLASS_NAMES[effectiveTone])}
            />
            {plan ? (
              <>
                <span aria-hidden className="min-w-0 truncate">
                  {authExpiryShort ? `${plan} · ${authExpiryShort}` : plan}
                </span>
                <span className="sr-only">
                  {authExpiryShort ? `${summary.headline} · ${authExpiryShort}` : summary.headline}
                </span>
              </>
            ) : (
              <span className="min-w-0 truncate">
                {version.progress ??
                  (authExpiryShort ? `${summary.headline} · ${authExpiryShort}` : summary.headline)}
              </span>
            )}
          </span>
        </span>
      </button>
      {offersSignIn ? (
        <QuickSignInButton
          environmentId={environmentId}
          instanceId={instanceId}
          providerName={name}
          renews={isAuthExpiringSoon}
          onSelect={onSelect}
        />
      ) : null}
    </div>
  );
}
