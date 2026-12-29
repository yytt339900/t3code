import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useNavigate } from "@tanstack/react-router";
import {
  CHATGPT_USAGE_URL,
  collectHttpQuotaPools,
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  type HttpQuotaReauthAction,
  type LimitAccount,
  type LimitPool,
  type LimitPoolMember,
  type LimitPoolWindow,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
  type ResetCreditChoice,
} from "@t3tools/shared/usageLimits";
import { T, Var, useGT, useMessages, plural, part } from "gt-react";
import type { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  AlertTriangleIcon,
  ExternalLinkIcon,
  InfoIcon,
  RefreshCwIcon,
  TicketIcon,
} from "lucide-react";
import {
  createContext,
  Fragment,
  type ReactNode,
  type RefObject,
  use,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { ensureLocalApi } from "../../localApi";
import { useClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  deriveProviderInstanceEntries,
  resolveProviderInstanceInitials,
  sortProviderInstanceEntries,
} from "../../providerInstances";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import {
  formatProviderAuthExpiry,
  getProviderAuthExpiry,
  type ProviderAuthExpiry,
} from "../settings/providerAuthExpiry";
import { useInlineProviderAuth } from "../settings/useInlineProviderAuth";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { OpenAI } from "../Icons";
import { Alert, AlertTitle } from "../ui/alert";
import { Popover, PopoverCreateHandle, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  PaceIcon,
  ResetCreditDialog,
  barColor,
  usePaceMark,
  usePaceMarkCrossesText,
  useResetCredit,
} from "./UsageLimits";
import { UsageProviderIcon } from "./UsageProviderIcon";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  cursorUsageWindowDetails,
  formatDuration,
  formatResetsIn,
  resetCreditChoices,
  WEEKLY_LIMIT_USED_UP,
} from "@t3tools/shared/usageLimitsCopy";

export function accountInitials(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase() || "?";
}

function accountHue(email: string): number {
  let hash = 0;
  for (let index = 0; index < email.length; index += 1) {
    hash = (hash * 31 + email.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
}

export function AccountChip({ email }: { readonly email: string }) {
  const hue = accountHue(email);
  const gt = useGT();
  return (
    <span
      role="img"
      aria-label={gt`Account ${{ initials: accountInitials(email) }}`}
      className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-3xs leading-none font-semibold"
      style={{ backgroundColor: `oklch(0.85 0.08 ${hue})`, color: `oklch(0.35 0.1 ${hue})` }}
    >
      {accountInitials(email)}
    </span>
  );
}

type LimitPresentations = Parameters<typeof collectLimitAccounts>[0];

/** The model picker's initials for the instance that names this account. */
function pickerInitials(account: LimitAccount, presentations: LimitPresentations) {
  if (!account.namedBy) return undefined;
  const { environmentId, instanceId } = account.namedBy;
  const entries = sortProviderInstanceEntries(
    deriveProviderInstanceEntries(presentations.get(environmentId)?.serverConfig?.providers ?? []),
  );
  const entry = entries.find((candidate) => candidate.instanceId === instanceId);
  return entry && resolveProviderInstanceInitials(entry, entries);
}

function PoolDriverIcon({
  driver,
  displayName,
  accentColor,
  showBadge,
  badgeText,
  indicatorBackground,
  className,
}: {
  readonly driver: LimitAccount["driver"];
  readonly displayName: string;
  readonly accentColor?: string | undefined;
  readonly showBadge?: boolean | undefined;
  readonly badgeText?: string | undefined;
  readonly indicatorBackground: string;
  readonly className?: string | undefined;
}) {
  const brandIcon = driver === "zcode" ? "zcode" : driver === "qwen" ? "qwen" : null;
  if (brandIcon !== null) {
    return (
      <span
        className={cn(
          "relative inline-flex size-5 shrink-0 items-center justify-center",
          className,
        )}
      >
        <UsageProviderIcon provider={brandIcon} className="size-4 text-foreground/80" />
      </span>
    );
  }
  return (
    <ProviderInstanceIcon
      driverKind={driver}
      displayName={displayName}
      accentColor={accentColor}
      {...(showBadge !== undefined ? { showBadge } : {})}
      {...(badgeText !== undefined ? { badgeText } : {})}
      indicatorBackground={indicatorBackground}
      className={cn("size-5", className)}
      iconClassName="size-4 text-foreground/80"
    />
  );
}

function AccountAvatar({
  account,
  badgeText,
  className,
}: {
  readonly account: LimitAccount;
  readonly badgeText: string | undefined;
  readonly className?: string;
}) {
  if (account.redeem || account.driver === "zcode" || account.driver === "qwen") {
    return (
      <PoolDriverIcon
        driver={account.driver}
        displayName={
          account.displayName ??
          providerClients.get(account.driver)?.label ??
          String(account.driver)
        }
        accentColor={account.accentColor}
        showBadge={Boolean(account.redeem && account.displayName)}
        badgeText={badgeText}
        indicatorBackground="var(--popover)"
        className={className}
      />
    );
  }
  return account.email ? <AccountChip email={account.email} /> : null;
}

function AccountName({
  account,
  className,
}: {
  readonly account: LimitAccount;
  readonly className?: string;
}) {
  if (account.displayName) return <span className={className}>{account.displayName}</span>;
  if (account.email) {
    return (
      <span className={cn("inline-flex min-w-0 items-center", className)}>
        <AccountChip email={account.email} />
      </span>
    );
  }
  return (
    <span className={className}>
      {providerClients.get(account.driver)?.label ?? String(account.driver)}
    </span>
  );
}

function Row({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-foreground tabular-nums">{children}</dd>
    </div>
  );
}

function SegmentPopover({
  account,
  badgeText,
  window,
  blockedByWeekly,
  reset,
  now,
  redeem,
  onRedeem,
}: {
  readonly account: LimitAccount;
  readonly badgeText: string | undefined;
  readonly window: LimitPoolMember["window"];
  readonly blockedByWeekly: boolean;
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly now: number;
  readonly redeem: ReturnType<typeof useResetCredit> | null;
  readonly onRedeem: (choice: ResetCreditChoice) => void;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const gt = useGT();
  const m = useMessages();
  const remaining = remainingPercent(window);
  const displayed = usageLimitDisplayPercent(remaining, showUsed);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsIn = formatResetsIn(window, now, m, "in");
  const where =
    account.environments.length > 0
      ? account.environments.map((environment) => environment.label).join(", ")
      : account.sourceLabel;
  const choices =
    redeem && account.redeem && account.limits.resetCredits?.availableCount
      ? resetCreditChoices(account.limits.resetCredits, account.redeem.input, now, true, m)
      : [];
  return (
    <div className="flex w-72 max-w-[calc(100vw-3rem)] flex-col gap-2.5 text-xs">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="flex items-center gap-2 text-sm font-medium text-foreground">
          <AccountAvatar account={account} badgeText={badgeText} />
          <span dir="auto" className="truncate">
            {account.displayName ?? providerClients.get(account.driver)?.label ?? account.driver}
          </span>
        </span>
        {account.email ? (
          <RedactedSensitiveText
            value={account.email}
            ariaLabel={gt`Toggle account email visibility`}
            revealTooltip={gt`Click to reveal email`}
            hideTooltip={gt`Click to hide email`}
            className="w-fit"
          />
        ) : null}
      </div>
      <dl className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        {account.plan ? (
          <Row label={gt({ context: "subscription plan" })`Plan`}>{account.plan}</Row>
        ) : null}
        {where ? (
          <Row
            label={
              account.environments.length > 0
                ? gt`Signed in`
                : gt({ context: "signed in through a source" })`Via`
            }
          >
            {where}
          </Row>
        ) : null}
      </dl>
      <dl className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        {blockedByWeekly ? (
          <span className="text-foreground">{m(WEEKLY_LIMIT_USED_UP)}</span>
        ) : (
          <Row
            label={
              showUsed
                ? gt({ context: "consumed usage" })`Used`
                : gt({ context: "remaining usage" })`Left`
            }
          >
            {displayed}%
          </Row>
        )}
        {window.resetsAt ? (
          <Row label={gt({ context: "when the usage window resets" })`Resets`}>
            {formatUpcomingTimestamp(window.resetsAt, timestampFormat, now, undefined, m)}
            {resetsIn ? ` · ${resetsIn}` : ""}
          </Row>
        ) : null}
        {timeLeft !== null ? (
          <Row label={gt`Even pace`}>
            {showUsed
              ? gt`${{ elapsed: usageLimitDisplayPercent(timeLeft, true) }}% used by now`
              : gt`${{ timeLeft }}% left by now`}
          </Row>
        ) : null}
        {reset && reset.restoresPercent > 0 ? (
          <Row label={gt({ context: "a reset credit restores part of the pool" })`Restores`}>
            {gt`+${{ percent: reset.restoresPercent }}% of pool`}
          </Row>
        ) : null}
      </dl>
      {choices.length > 0 && redeem ? (
        <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2.5 text-muted-foreground">
          {choices.map((choice) => (
            <span key={choice.key} className="flex items-center gap-3">
              <span className="tabular-nums">{choice.summary}</span>
              {choice.availableCount > 0 ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={redeem.busyKey !== null || !redeem.canManageProviders}
                  className="ms-auto"
                  onClick={() => onRedeem(choice)}
                >
                  {redeem.busyKey === choice.key ? gt`Using…` : choice.actionLabel}
                </Button>
              ) : null}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Every segment on the page shares one popover, so hovering or clicking another
 * segment moves it instead of opening a second one. The payload is the segment
 * it currently describes.
 */
type SegmentPayload = Omit<Parameters<typeof SegmentPopover>[0], "now" | "onRedeem" | "badgeText">;
const SegmentPopoverContext = createContext<ReturnType<
  typeof PopoverCreateHandle<SegmentPayload>
> | null>(null);

function ActiveSegmentPopover({
  handle,
  actions,
  payload,
  pools,
  presentations,
  now,
}: {
  readonly handle: ReturnType<typeof PopoverCreateHandle<SegmentPayload>>;
  readonly actions: RefObject<PopoverPrimitive.Root.Actions | null>;
  readonly payload: SegmentPayload;
  readonly pools: readonly LimitPool[];
  readonly presentations: LimitPresentations;
  readonly now: number;
}) {
  const available = pools.some((pool) =>
    displayLimitWindows(pool).some((window) =>
      window.members.some(
        (member) =>
          member.account.key === payload.account.key &&
          member.window.id === payload.window.id &&
          member.window.kind === payload.window.kind &&
          Boolean(member.account.redeem) === Boolean(payload.redeem),
      ),
    ),
  );
  // The trigger is gone, so the popup has nothing to anchor to: an exit transition would
  // slide it to the viewport origin. Unmount it outright, which also clears Base UI's
  // active-trigger bookkeeping so the segment can open again when it comes back.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the popover handle and unmounts the Base UI popup before paint when its trigger is gone
  useLayoutEffect(() => {
    if (available) return;
    handle.close();
    actions.current?.unmount();
  }, [available, handle, actions]);
  return (
    <PopoverPopup side="top" sideOffset={6}>
      <SegmentPopover
        {...payload}
        badgeText={pickerInitials(payload.account, presentations)}
        now={now}
        onRedeem={(choice) => {
          handle.close();
          payload.redeem?.confirm(choice);
        }}
      />
    </PopoverPopup>
  );
}

/**
 * The confirm is a sibling of the popover, not a child: dialogs stack under
 * popovers, and the popover closes as the confirm opens.
 */
function PoolSegment({
  account,
  ...props
}: {
  readonly account: LimitAccount;
  readonly window: LimitPoolMember["window"];
  readonly blockedByWeekly: boolean;
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly refillPercent: number;
  readonly color: string;
  readonly now: number;
  readonly index: number;
  readonly showAccountName: boolean;
}) {
  return account.redeem ? (
    <RedeemableSegment account={account} redeemAt={account.redeem} {...props} />
  ) : (
    <SegmentTriggers account={account} redeem={null} {...props} />
  );
}

function RedeemableSegment({
  redeemAt,
  ...props
}: Omit<Parameters<typeof SegmentTriggers>[0], "redeem"> & {
  readonly redeemAt: NonNullable<LimitAccount["redeem"]>;
}) {
  const redeem = useResetCredit(redeemAt.environmentId);
  const gt = useGT();
  return (
    <>
      <SegmentTriggers redeem={redeem} {...props} />
      <ResetCreditDialog
        open={redeem.confirming}
        onOpenChange={redeem.setConfirming}
        choice={redeem.choice}
        onConfirm={() => void redeem.redeem()}
        disabled={!redeem.canManageProviders}
      />
      {/* The popover closed before the confirm, so progress and the outcome need a home outside it. */}
      {redeem.busyKey !== null || redeem.status ? (
        <span role="status" className="col-span-full text-xs text-muted-foreground">
          <AccountName account={props.account} className="font-medium text-foreground" />{" "}
          {redeem.busyKey !== null ? gt`Using reset credit…` : redeem.status}
        </span>
      ) : null}
    </>
  );
}

function SegmentTriggers({
  account,
  window,
  blockedByWeekly,
  reset,
  redeem,
  refillPercent,
  color,
  now,
  index,
  showAccountName,
}: SegmentPayload & {
  readonly refillPercent: number;
  readonly color: string;
  readonly now: number;
  readonly index: number;
  readonly showAccountName: boolean;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const popover = use(SegmentPopoverContext) ?? undefined;
  const payload: SegmentPayload = { account, window, blockedByWeekly, reset, redeem };
  const remaining = remainingPercent(window);
  const displayed = usageLimitDisplayPercent(remaining, showUsed);
  const timeLeft = paceRemainingPercent(window, now);
  const pacePercent = timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed);
  const [segmentRef, paceMark] = usePaceMark(pacePercent);
  const m = useMessages();
  const resetsIn = formatResetsIn(window, now, m);
  const refillIn = formatResetsIn(window, now, m, "refill");
  const credits = account.limits.resetCredits?.availableCount ?? 0;
  const gt = useGT();
  const name =
    account.displayName ?? (account.email ? accountInitials(account.email) : account.driver);
  const blockedLabel = blockedByWeekly ? m(WEEKLY_LIMIT_USED_UP) : null;
  const segmentLabel = [
    blockedLabel
      ? `${name}: ${blockedLabel}`
      : showUsed
        ? gt`${{ name }}: ${{ used: displayed }}% used`
        : gt`${{ name }}: ${{ remaining }}% left`,
    resetsIn,
    timeLeft === null ? null : gt`${{ timeLeft }}% of the window left`,
    credits
      ? gt`${plural(
          { count: credits },
          {
            one: part`${{ count: credits }} reset credit banked`,
            other: part`${{ count: credits }} reset credits banked`,
          },
        )}`
      : null,
  ]
    .filter(Boolean)
    .join(", ");
  const [markRef, markCrossesText] = usePaceMarkCrossesText();
  const showRefillHatch = remaining < 100 && Boolean(reset) && refillPercent > 0;
  const hatchWidth = Math.min(100 - remaining, refillPercent);
  // A bare 45° gradient repeats every 5√2px, so some stripes rasterize thinner; a whole-pixel tile doesn't.
  const hatchPattern = {
    backgroundImage: `repeating-linear-gradient(135deg, transparent 0 1px, ${color} 1px 2px, transparent 2px 50%)`,
    backgroundSize: "7px 7px",
  };
  return (
    <>
      <PopoverTrigger
        handle={popover}
        payload={payload}
        openOnHover
        render={
          <button
            ref={segmentRef}
            data-pace-bar
            type="button"
            style={{ gridColumn: index, gridRow: 1 }}
            aria-label={segmentLabel}
            className="relative h-5 min-w-0 cursor-pointer rounded-md bg-muted text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background data-[popup-open]:ring-1 data-[popup-open]:ring-inset data-[popup-open]:ring-border @2xl/pool:h-8"
          />
        }
      >
        <div aria-hidden className="absolute inset-0 overflow-hidden rounded-md">
          <div
            aria-hidden
            className="absolute inset-y-0 left-0 overflow-hidden rounded-md"
            style={{ width: `${displayed}%` }}
          >
            <div className="absolute inset-0 opacity-35" style={{ backgroundColor: color }} />
            {showUsed && showRefillHatch && displayed > 0 ? (
              <div
                aria-hidden
                className="absolute inset-y-0 right-0 opacity-20"
                style={{
                  width: `${(hatchWidth / displayed) * 100}%`,
                  ...hatchPattern,
                }}
              />
            ) : null}
          </div>
          {!showUsed && showRefillHatch ? (
            <div
              aria-hidden
              className="absolute inset-y-0 right-0 opacity-20"
              style={{
                width: `${hatchWidth}%`,
                ...hatchPattern,
              }}
            />
          ) : null}
          {paceMark ? (
            <span
              key={segmentLabel}
              ref={markRef}
              className="absolute inset-y-0 flex w-1.5 -translate-x-1/2 flex-col justify-between"
              style={paceMark.tick}
            >
              {markCrossesText ? (
                <>
                  <span className="flex h-1 justify-center rounded-b-xs bg-background pb-px @2xl/pool:h-1.5 @2xl/pool:py-px">
                    <span className="w-0.5 rounded-full bg-foreground" />
                  </span>
                  <span className="flex h-1 justify-center rounded-t-xs bg-background pt-px @2xl/pool:h-1.5 @2xl/pool:py-px">
                    <span className="w-0.5 rounded-full bg-foreground" />
                  </span>
                </>
              ) : (
                <span className="flex h-full justify-center bg-background py-0.5">
                  <span className="w-0.5 rounded-full bg-foreground" />
                </span>
              )}
            </span>
          ) : null}
        </div>
        <span
          aria-hidden
          className="absolute inset-0 flex items-center justify-center overflow-hidden rounded-md text-3xs leading-none font-semibold text-foreground/80 tabular-nums @2xl/pool:hidden"
        >
          <span data-pace-text>{index}</span>
        </span>
        <div className="relative hidden h-full min-w-0 items-center gap-1.5 overflow-hidden rounded-md px-2 text-xs @2xl/pool:flex">
          {showAccountName ? (
            <span data-pace-text className="flex min-w-0">
              <AccountName
                account={account}
                className="min-w-0 truncate font-medium text-foreground"
              />
            </span>
          ) : null}
          {/* A single-account bar repeats the headline percentage. */}
          {blockedLabel ? (
            <span data-pace-text className="min-w-0 truncate font-semibold text-foreground">
              {blockedLabel}
            </span>
          ) : showAccountName ? (
            <span data-pace-text className="shrink-0 font-semibold text-foreground tabular-nums">
              {usageLimitDisplayPercent(remaining, showUsed)}%
            </span>
          ) : null}
          {resetsIn || credits ? (
            <span
              data-pace-text
              className={cn(
                "flex min-w-0 items-center gap-1.5 overflow-hidden rounded-sm bg-background/85 px-1.5 py-0.5 text-2xs whitespace-nowrap text-foreground tabular-nums",
                // The marker uses physical left even in RTL. Keep the badge in the opposite half.
                !showAccountName && pacePercent !== null
                  ? ["max-w-[calc(50%-0.5rem)]", pacePercent > 50 ? "mr-auto" : "ml-auto"]
                  : "ms-auto",
              )}
            >
              {refillIn ?? ""}
              {credits ? (
                <>
                  {resetsIn ? (
                    <span aria-hidden className="text-muted-foreground">
                      ·
                    </span>
                  ) : null}
                  <span aria-hidden className="inline-flex items-center gap-0.5 font-semibold">
                    <TicketIcon className="size-3" aria-hidden />
                    {credits}
                  </span>
                </>
              ) : null}
            </span>
          ) : null}
        </div>
      </PopoverTrigger>
      <LegendRow payload={payload} color={color} now={now} index={index} />
    </>
  );
}

function LegendRow({
  payload,
  color,
  now,
  index,
}: {
  readonly payload: SegmentPayload;
  readonly color: string;
  readonly now: number;
  readonly index: number;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const popover = use(SegmentPopoverContext) ?? undefined;
  const { account, window, blockedByWeekly } = payload;
  const remaining = remainingPercent(window);
  const m = useMessages();
  const resetsIn = formatResetsIn(window, now, m, "refill");
  const credits = account.limits.resetCredits?.availableCount ?? 0;
  const gt = useGT();
  return (
    <PopoverTrigger
      handle={popover}
      payload={payload}
      style={{ gridColumn: "1 / -1", gridRow: index + 1 }}
      render={<Button variant="ghost" size="compact" />}
      className="min-w-0 @2xl/pool:hidden"
    >
      <span className="relative inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-3xs leading-none font-semibold text-foreground/80 tabular-nums">
        <span
          aria-hidden
          className="absolute inset-0 rounded-sm opacity-35"
          style={{ backgroundColor: color }}
        />
        <span className="sr-only">{`${gt`Segment`} `}</span>
        <span className="relative">{index}</span>
      </span>
      <AccountName account={account} className="min-w-0 truncate font-medium text-foreground" />
      <span className="shrink-0 font-semibold text-foreground tabular-nums">
        {blockedByWeekly
          ? m(WEEKLY_LIMIT_USED_UP)
          : `${usageLimitDisplayPercent(remaining, showUsed)}%`}
      </span>
      <span className="ms-auto flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground tabular-nums">
        {resetsIn ?? ""}
        {credits ? (
          <>
            {resetsIn ? <span aria-hidden>·</span> : null}
            <span
              aria-hidden
              className="inline-flex items-center gap-0.5 font-semibold text-foreground"
            >
              <TicketIcon className="size-3" aria-hidden />
              {credits}
            </span>
            <span className="sr-only">
              {gt`${plural(
                { count: credits },
                {
                  one: part`${{ count: credits }} reset credit banked`,
                  other: part`${{ count: credits }} reset credits banked`,
                },
              )}`}
            </span>
          </>
        ) : null}
      </span>
    </PopoverTrigger>
  );
}

function PoolBar({
  pool,
  color,
  now,
}: {
  readonly pool: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
}) {
  const restores = new Map(pool.resets.map((reset) => [reset.member.account.key, reset]));
  const gt = useGT();
  return (
    <div className="@container/pool min-w-0">
      <div
        className="grid gap-x-1 gap-y-1"
        style={{ gridTemplateColumns: `repeat(${pool.columns.length}, minmax(0, 1fr))` }}
      >
        {pool.columns.map((member, position) =>
          member.window ? (
            <PoolSegment
              key={member.account.key}
              account={member.account}
              window={member.window}
              blockedByWeekly={member.blockedByWeekly}
              reset={restores.get(member.account.key)}
              refillPercent={member.refillPercent}
              color={normalizeProviderAccentColor(member.account.accentColor) ?? color}
              now={now}
              index={position + 1}
              showAccountName={pool.columns.length > 1}
            />
          ) : pool.kind === "monthly" && member.account.limits.zeroSpendCap ? (
            <div
              key={member.account.key}
              style={{ gridColumn: position + 1, gridRow: 1 }}
              className="flex h-5 min-w-0 items-center justify-center gap-1.5 overflow-hidden rounded-md border border-dashed border-border text-3xs whitespace-nowrap text-muted-foreground @2xl/pool:h-8 @2xl/pool:justify-start @2xl/pool:px-2 @2xl/pool:text-xs"
            >
              <AccountName
                account={member.account}
                className="hidden min-w-0 truncate @2xl/pool:inline-flex"
              />
              {gt`$0 cap`}
            </div>
          ) : null,
        )}
      </div>
    </div>
  );
}

function PoolWindowCard({
  pool,
  color,
  now,
  label,
  description,
}: {
  readonly pool: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
  readonly label?: string | null | undefined;
  readonly description?: string | undefined;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const m = useMessages();
  const nextRefill = pool.resets.find((reset) => reset.at > now && reset.restoresPercent > 0);
  return (
    <div className="grid items-center gap-x-6 gap-y-3 rounded-lg border border-border/60 p-4 md:grid-cols-[11rem_minmax(0,1fr)]">
      <div className="flex flex-col gap-1">
        {label !== null ? (
          <span className="text-sm font-medium text-foreground">{label ?? pool.label}</span>
        ) : null}
        <span className="flex items-baseline gap-2">
          <span className="text-3xl font-semibold text-foreground tabular-nums">
            {usageLimitDisplayPercent(pool.remainingPercent, showUsed)}%
          </span>
          <span className="inline-flex items-center gap-2 text-sm text-muted-foreground">
            <span>
              {showUsed ? (
                <T context="consumed usage percentage">used</T>
              ) : (
                <T context="remaining usage percentage">left</T>
              )}
            </span>
            {pool.pace ? <PaceIcon pace={pool.pace} /> : null}
          </span>
        </span>
        {nextRefill && pool.columns.length > 1 ? (
          <span className="text-xs text-muted-foreground tabular-nums">
            <T context="usage limit refill">
              <span className="font-medium text-foreground">
                ↻ +<Var>{nextRefill.restoresPercent}</Var>%
              </span>{" "}
              in <Var>{formatDuration(nextRefill.at - now, m)}</Var>
            </T>
          </span>
        ) : null}
      </div>
      <PoolBar pool={pool} color={color} now={now} />
      {description ? (
        <p className="text-xs text-muted-foreground md:col-span-2">{description}</p>
      ) : null}
    </div>
  );
}

function HttpQuotaReauthCard({ reauth }: { readonly reauth: HttpQuotaReauthAction }) {
  const canManageProviders = useEnvironmentScope(reauth.environmentId, AuthProvidersManageScope);
  const runReauth = useAtomCommand(serverEnvironment.reauthUsageLimitSource, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(false);
  const [verificationUrl, setVerificationUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const gt = useGT();

  const startReauth = async () => {
    if (!readEnvironmentScope(reauth.environmentId, AuthProvidersManageScope)) return;
    setBusy(true);
    setError(null);
    const result = await runReauth({
      environmentId: reauth.environmentId,
      input: { sourceId: reauth.sourceId, accountId: reauth.accountId },
    });
    setBusy(false);
    if (result._tag === "Success") {
      if (result.value.status === "authenticated") {
        setPending(false);
        setVerificationUrl(null);
        return;
      }
      setPending(true);
      const url = result.value.verificationUrl ?? null;
      setVerificationUrl(url);
      if (url) void ensureLocalApi().shell.openExternal(url);
      return;
    }
    setPending(false);
    setError(gt`Could not start sign-in. Try again.`);
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-border/60 p-4">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="text-sm font-medium text-foreground">
          {pending ? <T>Waiting for sign-in…</T> : <T>Sign-in expired</T>}
        </span>
        <p className="text-xs text-muted-foreground">
          {error ??
            (pending ? (
              <T>Complete authorization in your browser. Limits will refresh automatically.</T>
            ) : (
              (reauth.reason ?? <T>Sign in again to refresh subscription limits.</T>)
            ))}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {verificationUrl ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => void ensureLocalApi().shell.openExternal(verificationUrl)}
          >
            <T>Open browser</T>
            <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
          </Button>
        ) : null}
        <Button
          size="xs"
          variant={pending ? "outline" : "default"}
          disabled={busy || !canManageProviders}
          onClick={() => void startReauth()}
        >
          <RefreshCwIcon className="size-3.5" aria-hidden="true" />
          {busy ? <T>Starting…</T> : pending ? <T>Retry</T> : <T>Sign in again</T>}
        </Button>
      </div>
    </div>
  );
}

type ExternalUsageLink = ReturnType<typeof collectExternalUsageLinks>[number];

function ExternalUsageMessage({ link }: { readonly link: ExternalUsageLink }) {
  return link.url === CHATGPT_USAGE_URL ? (
    <T>
      T3 Code cannot show limits for ChatGPT connections. View your usage in ChatGPT, or use a Codex
      CLI subscription login to see limits here.
    </T>
  ) : (
    (link.message ?? null)
  );
}

function ManageUsageButton({ link }: { readonly link: ExternalUsageLink }) {
  const gt = useGT();
  return (
    <Button
      variant="ghost-muted"
      size="xs"
      onClick={() => void ensureLocalApi().shell.openExternal(link.url)}
    >
      {gt`Manage usage`}
      <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
    </Button>
  );
}

/** A provider that already has limit bars keeps its external usage note behind an info button. */
function ExternalUsageInfo({ link }: { readonly link: ExternalUsageLink }) {
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        render={<Button size="icon-micro" variant="ghost-muted" aria-label={link.label} />}
      >
        <InfoIcon className="size-3.5" />
      </PopoverTrigger>
      <PopoverPopup
        side="bottom"
        align="start"
        width="md"
        padding="compact"
        aria-label={link.label}
      >
        <div className="flex flex-col items-start gap-1.5 text-xs">
          <p className="text-foreground">
            <ExternalUsageMessage link={link} />
          </p>
          <p className="break-words text-muted-foreground">{link.accounts.join(", ")}</p>
          <span className="-ms-2">
            <ManageUsageButton link={link} />
          </span>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

interface ProviderAuthAttention {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly displayName: string;
  readonly accentColor?: string | undefined;
  readonly reason: "unauthenticated" | "expiring";
  readonly expiry: ProviderAuthExpiry | null;
}

function collectProviderAuthAttention(
  presentations: Parameters<typeof collectLimitAccounts>[0],
  now: number,
): readonly ProviderAuthAttention[] {
  const items: ProviderAuthAttention[] = [];
  for (const [environmentId, presentation] of presentations) {
    const environmentLabel = presentation.entry.target.label;
    for (const provider of presentation.serverConfig?.providers ?? []) {
      if (!provider.enabled || !provider.installed || provider.setup?.canAuthenticate !== true) {
        continue;
      }
      const isUnauthenticated = provider.auth.status === "unauthenticated";
      const expiry = getProviderAuthExpiry(provider.auth, now);
      if (!isUnauthenticated && !expiry?.isExpiringSoon) continue;
      items.push({
        key: `${environmentId}:${provider.instanceId}`,
        environmentId,
        environmentLabel,
        instanceId: provider.instanceId,
        driver: provider.driver,
        displayName:
          provider.displayName?.trim() ||
          providerClients.get(provider.driver)?.label ||
          String(provider.driver),
        ...(provider.accentColor
          ? { accentColor: normalizeProviderAccentColor(provider.accentColor) }
          : {}),
        reason: isUnauthenticated ? "unauthenticated" : "expiring",
        expiry,
      });
    }
  }
  return items;
}

function ProviderAuthAttentionCard({
  item,
  multiEnvironment,
}: {
  readonly item: ProviderAuthAttention;
  readonly multiEnvironment: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const [callbackCode, setCallbackCode] = useState("");
  const auth = useInlineProviderAuth({
    environmentId: item.environmentId,
    instanceId: item.instanceId,
    onFallbackToSettings: () => {
      void navigate({
        to: "/settings/providers",
        search: { environmentId: item.environmentId, instanceId: item.instanceId },
      });
    },
  });

  const isExpiring = item.reason === "expiring" && item.expiry !== null;
  const heading = multiEnvironment
    ? `${item.displayName} · ${item.environmentLabel}`
    : item.displayName;
  const statusLine = auth.active
    ? auth.auth?.phase === "verifying"
      ? gt`Checking your account…`
      : gt`Waiting for sign-in…`
    : isExpiring
      ? formatProviderAuthExpiry(item.expiry, messages)
      : gt`Not signed in`;
  const detail =
    auth.error ??
    (auth.active
      ? auth.acceptsCallback
        ? gt`Complete authorization in your browser, then paste the code below.`
        : gt`Complete authorization in your browser. Limits will refresh automatically.`
      : isExpiring
        ? gt`Renew sign-in now to avoid an interruption.`
        : gt`Sign in again to use this account and refresh subscription limits.`);

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border/60 p-4">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <PoolDriverIcon
              driver={item.driver}
              displayName={item.displayName}
              accentColor={item.accentColor}
              showBadge={Boolean(item.accentColor)}
              indicatorBackground="var(--background)"
            />
            <span className="text-sm font-medium text-foreground">{heading}</span>
            <span
              className={cn(
                "text-xs font-medium",
                isExpiring && !auth.active ? "text-warning" : "text-destructive",
              )}
            >
              {statusLine}
            </span>
          </div>
          <p className={cn("text-xs", auth.error ? "text-destructive" : "text-muted-foreground")}>
            {detail}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {auth.url ? (
            <Button
              size="xs"
              variant="outline"
              disabled={auth.pending}
              onClick={() => void auth.openBrowser()}
            >
              <T>Open browser</T>
              <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
            </Button>
          ) : null}
          {auth.active ? (
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={auth.pending}
              onClick={() => void auth.cancel()}
            >
              <T>Cancel</T>
            </Button>
          ) : (
            <Button
              size="xs"
              variant={isExpiring ? "outline" : "default"}
              disabled={auth.pending || !auth.canManageProviders}
              onClick={() => void auth.start()}
            >
              <RefreshCwIcon className="size-3.5" aria-hidden="true" />
              {auth.pending ? (
                <T>Starting…</T>
              ) : isExpiring ? (
                <T>Renew sign-in</T>
              ) : (
                <T>Sign in again</T>
              )}
            </Button>
          )}
        </div>
      </div>
      {auth.acceptsCallback ? (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void auth.submitCallback(callbackCode).then((sent) => {
              if (sent) setCallbackCode("");
            });
          }}
        >
          <Input
            size="sm"
            type={item.driver === "claudeAgent" ? "password" : "url"}
            autoComplete="off"
            value={callbackCode}
            disabled={auth.pending}
            maxLength={16_384}
            placeholder={
              item.driver === "claudeAgent"
                ? gt`Paste the code from claude.ai`
                : gt`Paste callback URL`
            }
            onChange={(event) => setCallbackCode(event.target.value)}
          />
          <Button
            type="submit"
            size="xs"
            variant="outline"
            disabled={auth.pending || !callbackCode.trim()}
          >
            <T>Continue</T>
          </Button>
        </form>
      ) : null}
    </div>
  );
}

function PoolSection({
  pool,
  now,
  label: explicitLabel,
  reauth,
  authAlerts = [],
  multiEnvironment = false,
  links = [],
}: {
  readonly pool: LimitPool;
  readonly now: number;
  readonly label?: string | undefined;
  readonly reauth?: HttpQuotaReauthAction | null | undefined;
  readonly authAlerts?: readonly ProviderAuthAttention[];
  readonly multiEnvironment?: boolean;
  readonly links?: readonly ExternalUsageLink[];
}) {
  const color = barColor(pool.driver);
  const label = explicitLabel ?? providerClients.get(pool.driver)?.label ?? String(pool.driver);
  const windows = displayLimitWindows(pool);
  const m = useMessages();
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center gap-1">
        <h2 className="flex items-center gap-2 text-sm font-medium text-foreground">
          <PoolDriverIcon
            driver={pool.driver}
            displayName={label}
            indicatorBackground="var(--background)"
          />
          {label}
        </h2>
        {links.map((link) => (
          <ExternalUsageInfo key={`${link.driver}:${link.url}`} link={link} />
        ))}
      </div>
      {windows.map((window) => {
        const details =
          pool.driver === "cursor" ? cursorUsageWindowDetails(window.id, pool, m) : undefined;
        return (
          <PoolWindowCard
            key={`${window.kind}:${window.id}`}
            pool={window}
            color={color}
            now={now}
            label={details?.label}
            description={details?.description}
          />
        );
      })}
      {reauth && windows.length === 0 ? <HttpQuotaReauthCard reauth={reauth} /> : null}
      {authAlerts.map((item) => (
        <ProviderAuthAttentionCard key={item.key} item={item} multiEnvironment={multiEnvironment} />
      ))}
    </section>
  );
}

export function UsageLimitsPooled({
  presentations,
  now,
}: {
  readonly presentations: LimitPresentations;
  readonly now: number;
}) {
  const m = useMessages();
  const [segmentPopover] = useState(() => PopoverCreateHandle<SegmentPayload>());
  const segmentPopoverActions = useRef<PopoverPrimitive.Root.Actions | null>(null);
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  const httpPools = collectHttpQuotaPools(presentations, now);
  const allPools = [...pools, ...httpPools.map((entry) => entry.pool)];
  const authAlerts = collectProviderAuthAttention(presentations, now);
  const multiEnvironment = presentations.size > 1;
  const unplacedAuthAlertsByDriver = (() => {
    const grouped = new Map<ProviderDriverKind, ProviderAuthAttention[]>();
    for (const alert of authAlerts) {
      if (pools.some((pool) => pool.driver === alert.driver)) continue;
      const existing = grouped.get(alert.driver);
      if (existing) existing.push(alert);
      else grouped.set(alert.driver, [alert]);
    }
    return [...grouped.entries()];
  })();
  const notices = collectLimitNotices(presentations, m);
  const externalLinks = collectExternalUsageLinks(presentations, m);
  const unplacedLinks = externalLinks.filter(
    (link) => !pools.some((pool) => pool.driver === link.driver),
  );
  return (
    <div className="flex flex-col gap-8">
      {pools.length === 0 &&
      httpPools.length === 0 &&
      authAlerts.length === 0 &&
      notices.length === 0 &&
      externalLinks.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>No provider on the selected environments reports subscription limits.</T>
        </p>
      ) : null}
      <SegmentPopoverContext value={segmentPopover}>
        {pools.map((pool) => (
          <Fragment key={pool.driver}>
            <PoolSection
              pool={pool}
              now={now}
              authAlerts={authAlerts.filter((item) => item.driver === pool.driver)}
              multiEnvironment={multiEnvironment}
              links={externalLinks.filter((link) => link.driver === pool.driver)}
            />
          </Fragment>
        ))}
        {unplacedAuthAlertsByDriver.map(([driver, alerts]) => {
          const driverLabel = providerClients.get(driver)?.label ?? String(driver);
          return (
            <section key={`auth-attention:${driver}`} className="flex flex-col gap-3">
              <div className="flex items-center gap-1">
                <h2 className="flex items-center gap-2 text-sm font-medium text-foreground">
                  <PoolDriverIcon
                    driver={driver}
                    displayName={driverLabel}
                    indicatorBackground="var(--background)"
                  />
                  {driverLabel}
                </h2>
              </div>
              {alerts.map((item) => (
                <ProviderAuthAttentionCard
                  key={item.key}
                  item={item}
                  multiEnvironment={multiEnvironment}
                />
              ))}
            </section>
          );
        })}
        {httpPools.map((entry) => (
          <Fragment key={entry.key}>
            <PoolSection pool={entry.pool} label={entry.label} reauth={entry.reauth} now={now} />
          </Fragment>
        ))}
      </SegmentPopoverContext>
      <Popover handle={segmentPopover} actionsRef={segmentPopoverActions}>
        {({ payload }) =>
          payload ? (
            <ActiveSegmentPopover
              handle={segmentPopover}
              actions={segmentPopoverActions}
              payload={payload}
              pools={allPools}
              presentations={presentations}
              now={now}
            />
          ) : null
        }
      </Popover>
      {unplacedLinks.map((link) => (
        <section
          key={`${link.driver}:${link.url}`}
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {link.url === CHATGPT_USAGE_URL ? (
              <OpenAI className="size-5 shrink-0" aria-hidden="true" />
            ) : null}
            <div className="min-w-0 space-y-1">
              <h2 className="text-sm font-medium">{link.label}</h2>
              <p className="text-xs break-words text-muted-foreground">
                {link.accounts.join(", ")}
              </p>
              <p className="max-w-xl text-xs text-muted-foreground empty:hidden">
                <ExternalUsageMessage link={link} />
              </p>
            </div>
          </div>
          <ManageUsageButton link={link} />
        </section>
      ))}
      <LimitNotices notices={notices} />
    </div>
  );
}

function LimitNotices({ notices }: { readonly notices: readonly string[] }) {
  if (notices.length === 0) return null;
  return (
    <Alert variant="warning" controlAlignment="first-line">
      <AlertTriangleIcon />
      {notices.map((notice) => (
        <AlertTitle key={notice} className="break-words">
          {notice}
        </AlertTitle>
      ))}
    </Alert>
  );
}
