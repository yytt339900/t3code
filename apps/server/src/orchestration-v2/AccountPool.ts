import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type AccountPoolStrategy,
  type ServerSettings,
} from "@t3tools/contracts/settings";

import { accountPoolKey } from "@t3tools/shared/accountPool";
import { applicableUsageWindows, exhaustedUsageWindow } from "@t3tools/shared/usageLimits";

export type { AccountPoolStrategy };

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const DEFAULT_ACCOUNT_POOL_SWITCH_MARGIN = 5;
const UNKNOWN_QUOTA_REMAINING = 50;
const DEFAULT_USAGE_LIMIT_COOLDOWN_MS = 15 * MINUTE_MS;
const MAX_RESET_BONUS = 10;
const IMMINENT_RESET_WINDOW_MS = 2 * HOUR_MS;

// Balanced mode preserves prompt cache until the active account either approaches exhaustion
// or lags far enough behind the pool's best account to warrant a context handoff.
const BALANCED_PREEMPTIVE_REMAINING_FLOOR = 20;
const BALANCED_PREEMPTIVE_MIN_GAIN = 10;
const BALANCED_REBALANCE_GAP = 25;
export const BALANCED_SWITCH_PROTECTION_MS = 10 * MINUTE_MS;

// Drain-first mode keeps prompt cache until the active account hits the low-water floor,
// then preemptively switches before a 429 rate-limit failure.
const LOW_WATER_REMAINING = 5;
// Parallel subagent fan-out overflows to peer accounts once projected remaining drops to or below this buffer.
const DRAIN_SUBAGENT_OVERFLOW_FLOOR = 15;

/**
 * A run already on an account spends quota its snapshot has not reported yet. Counting each as
 * this share of its narrowest window lets a fan-out spread until an account's extra remaining
 * quota outweighs the runs it already carries.
 */
const IN_FLIGHT_RUN_USED_PERCENT = 10;

const sharedAccountCooldowns = new Map<string, number>();
// Children routed but not yet stored; a parent's records list them once its dispatch commits.
const pendingDelegatedRoutes = new Map<ProviderInstanceId, number>();

export function recordAccountCooldown(input: {
  readonly instanceId: ProviderInstanceId;
  readonly resetAtIso?: string | null | undefined;
  readonly nowMs: number;
  readonly cooldowns?: Map<string, number>;
}): number {
  const map = input.cooldowns ?? sharedAccountCooldowns;
  const parsedResetMs =
    typeof input.resetAtIso === "string" ? Date.parse(input.resetAtIso) : Number.NaN;
  const expiresAtMs =
    Number.isFinite(parsedResetMs) && parsedResetMs > input.nowMs
      ? parsedResetMs
      : input.nowMs + DEFAULT_USAGE_LIMIT_COOLDOWN_MS;
  const existing = map.get(input.instanceId) ?? 0;
  const next = Math.max(existing, expiresAtMs);
  map.set(input.instanceId, next);
  return next;
}

export function isAccountInCooldown(
  instanceId: ProviderInstanceId,
  nowMs: number,
  cooldowns: ReadonlyMap<string, number> = sharedAccountCooldowns,
): boolean {
  const expiresAtMs = cooldowns.get(instanceId);
  return expiresAtMs !== undefined && expiresAtMs > nowMs;
}

export function providerSupportsModel(provider: ServerProvider, model: string): boolean {
  return provider.models.some(
    (entry) => entry.slug === model || (entry.aliases?.includes(model) ?? false),
  );
}

/** "credits" means the plan allowance is spent and Codex silently burns paid credits instead. */
export function codexCreditStatus(provider: ServerProvider, nowMs: number, model: string) {
  const limits = provider.usageLimits;
  const windows = limits?.windows ?? [];
  const creditWindow = windows.find((window) => window.id === "individual");
  const hasPlan = windows.some((window) => window.id === "primary" || window.id === "secondary");
  const canUseCredits =
    (creditWindow !== undefined
      ? creditWindow.usedPercent < 100
      : limits?.hasUsageCredits === true) && !limits?.zeroSpendCap;
  if (
    exhaustedUsageWindow(provider, nowMs, model) ||
    (!hasPlan && (creditWindow !== undefined || limits?.hasUsageCredits === true))
  ) {
    return canUseCredits ? "credits" : "exhausted";
  }
  return "subscription";
}

function fallbackWindowDurationMs(kind: "session" | "weekly" | "monthly" | "other"): number | null {
  switch (kind) {
    case "session":
      return 5 * HOUR_MS;
    case "weekly":
      return 7 * DAY_MS;
    case "monthly":
      return 30 * DAY_MS;
    default:
      return null;
  }
}

interface AnalyzedCandidate {
  readonly provider: ServerProvider;
  readonly index: number;
  readonly bottleneckRemaining: number;
  readonly projectedRemaining: number;
  readonly score: number;
  readonly activated: boolean;
  readonly soonestResetMs: number;
  readonly imminentResetMs: number;
}

function analyzeCandidate(
  provider: ServerProvider,
  index: number,
  model: string,
  nowMs: number,
  inFlightRuns: number,
): AnalyzedCandidate {
  const windows = provider.usageLimits?.unavailable
    ? []
    : applicableUsageWindows(provider, nowMs, model);
  const load = inFlightRuns * IN_FLIGHT_RUN_USED_PERCENT;
  if (windows.length === 0) {
    const projected = UNKNOWN_QUOTA_REMAINING - load;
    return {
      provider,
      index,
      bottleneckRemaining: UNKNOWN_QUOTA_REMAINING,
      projectedRemaining: projected,
      score: projected,
      activated: false,
      soonestResetMs: Number.POSITIVE_INFINITY,
      imminentResetMs: Number.POSITIVE_INFINITY,
    };
  }

  let bottleneckRemaining = 100;
  let projectedRemaining = Number.POSITIVE_INFINITY;
  let score = Number.POSITIVE_INFINITY;
  let activated = false;
  let soonestResetMs = Number.POSITIVE_INFINITY;
  let imminentResetMs = Number.POSITIVE_INFINITY;

  for (const window of windows) {
    const remaining = Math.max(0, Math.min(100, 100 - window.usedPercent));
    const effectiveRemaining = remaining - load;
    const resetMs = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
    const hasFutureReset = Number.isFinite(resetMs) && resetMs > nowMs;
    const durationMs =
      window.windowDurationMins !== undefined && window.windowDurationMins > 0
        ? window.windowDurationMins * MINUTE_MS
        : hasFutureReset
          ? fallbackWindowDurationMs(window.kind)
          : null;
    // A reset can break a near tie, but cannot outweigh a large gap in remaining quota.
    const bonus =
      hasFutureReset && durationMs !== null && durationMs > 0
        ? MAX_RESET_BONUS * Math.max(0, 1 - (resetMs - nowMs) / durationMs)
        : 0;
    score = Math.min(score, effectiveRemaining + bonus);
    if (remaining < bottleneckRemaining) bottleneckRemaining = remaining;
    if (effectiveRemaining < projectedRemaining) projectedRemaining = effectiveRemaining;

    if (window.usedPercent > 0 || (window.kind === "session" && hasFutureReset)) {
      activated = true;
    }
    if (hasFutureReset && remaining > 0) {
      if (resetMs < soonestResetMs) soonestResetMs = resetMs;
      if (resetMs - nowMs <= IMMINENT_RESET_WINDOW_MS && remaining > LOW_WATER_REMAINING) {
        if (resetMs < imminentResetMs) imminentResetMs = resetMs;
      }
    }
  }

  return {
    provider,
    index,
    bottleneckRemaining,
    projectedRemaining,
    score,
    activated,
    soonestResetMs,
    imminentResetMs,
  };
}

function compareBalanced(left: AnalyzedCandidate, right: AnalyzedCandidate): number {
  return (
    right.score - left.score ||
    right.projectedRemaining - left.projectedRemaining ||
    left.index - right.index
  );
}

function compareDrainFirst(left: AnalyzedCandidate, right: AnalyzedCandidate): number {
  const leftAbove = left.bottleneckRemaining > LOW_WATER_REMAINING ? 0 : 1;
  const rightAbove = right.bottleneckRemaining > LOW_WATER_REMAINING ? 0 : 1;
  if (leftAbove !== rightAbove) return leftAbove - rightAbove;

  const leftActive = left.activated ? 0 : 1;
  const rightActive = right.activated ? 0 : 1;
  if (leftActive !== rightActive) return leftActive - rightActive;

  if (left.activated) {
    const leftImminent = Number.isFinite(left.imminentResetMs) ? 0 : 1;
    const rightImminent = Number.isFinite(right.imminentResetMs) ? 0 : 1;
    if (leftImminent !== rightImminent) return leftImminent - rightImminent;
    if (leftImminent === 0 && left.imminentResetMs !== right.imminentResetMs) {
      return left.imminentResetMs - right.imminentResetMs;
    }
    if (left.bottleneckRemaining !== right.bottleneckRemaining) {
      return left.bottleneckRemaining - right.bottleneckRemaining;
    }
  }

  if (left.soonestResetMs !== right.soonestResetMs) {
    return left.soonestResetMs - right.soonestResetMs;
  }
  return left.index - right.index;
}

export function preferPooledSubagents(
  settings: Pick<
    ServerSettings,
    | "accountPoolEnabled"
    | "accountPoolPinnedInstances"
    | "projectSettingsOverrides"
    | "providerInstances"
  >,
  projectId: ProjectId,
  input: Pick<
    SelectBestPooledInstanceInput,
    "providers" | "requestedInstanceId" | "model" | "nowMs"
  >,
): boolean {
  if (!settings.accountPoolEnabled) return false;
  const requested = input.providers.find((p) => p.instanceId === input.requestedInstanceId);
  if (!requested || settings.accountPoolPinnedInstances[accountPoolKey(requested)] !== undefined)
    return false;
  return (
    collectEligibleCandidates({
      ...input,
      providers: input.providers.filter((p) =>
        resolveProjectProviderInstanceEnabled(settings, projectId, p.instanceId),
      ),
    }).length > 1
  );
}

function collectEligibleCandidates(
  input: Pick<
    SelectBestPooledInstanceInput,
    "providers" | "requestedInstanceId" | "model" | "nowMs" | "excludeInstanceIds" | "cooldowns"
  >,
): ReadonlyArray<ServerProvider> {
  const requested = input.providers.find(
    (provider) => provider.instanceId === input.requestedInstanceId,
  );
  if (requested === undefined) {
    return [];
  }

  const excluded = new Set<string>(input.excludeInstanceIds ?? []);
  const cooldowns = input.cooldowns ?? sharedAccountCooldowns;
  const poolKey = accountPoolKey(requested);

  const subscriptions: ServerProvider[] = [];
  const credits: ServerProvider[] = [];
  for (const provider of input.providers) {
    if (
      accountPoolKey(provider) !== poolKey ||
      !provider.enabled ||
      provider.status !== "ready" ||
      excluded.has(provider.instanceId) ||
      !providerSupportsModel(provider, input.model) ||
      isAccountInCooldown(provider.instanceId, input.nowMs, cooldowns)
    ) {
      continue;
    }
    if (provider.driver === "codex") {
      const status = codexCreditStatus(provider, input.nowMs, input.model);
      if (status === "credits") credits.push(provider);
      if (status === "subscription") subscriptions.push(provider);
    } else if (!exhaustedUsageWindow(provider, input.nowMs, input.model)) {
      subscriptions.push(provider);
    }
  }
  return subscriptions.length > 0 ? subscriptions : credits;
}

function pickBestCandidate(
  scored: ReadonlyArray<AnalyzedCandidate>,
  strategy: AccountPoolStrategy,
  hasInFlightMap: boolean,
): AnalyzedCandidate {
  if (strategy === "drain_first") {
    if (hasInFlightMap) {
      const comfortable = scored.filter(
        (candidate) => candidate.projectedRemaining > DRAIN_SUBAGENT_OVERFLOW_FLOOR,
      );
      if (comfortable.length > 0) {
        return [...comfortable].sort(compareDrainFirst)[0]!;
      }
      // Every candidate is heavily loaded during a fan-out: spread by projected headroom.
      return [...scored].sort(
        (left, right) =>
          right.projectedRemaining - left.projectedRemaining || compareBalanced(left, right),
      )[0]!;
    }
    return [...scored].sort(compareDrainFirst)[0]!;
  }
  return [...scored].sort(compareBalanced)[0]!;
}

export interface SelectBestPooledInstanceInput {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly requestedInstanceId: ProviderInstanceId;
  readonly model: string;
  readonly strategy: AccountPoolStrategy;
  readonly nowMs: number;
  readonly excludeInstanceIds?: ReadonlyArray<ProviderInstanceId>;
  readonly cooldowns?: ReadonlyMap<string, number>;
  readonly switchMargin?: number;
  /** Runs each instance already carries, which the reported quota does not reflect yet. */
  readonly inFlightByInstance?: ReadonlyMap<ProviderInstanceId, number>;
}

/**
 * Selects the optimal provider instance in the requested one's account pool for a new thread,
 * subagent, or failover.
 * Codex candidates with usable credit are considered after subscription quota.
 */
export function selectBestPooledInstance(
  input: SelectBestPooledInstanceInput,
): ProviderInstanceId | null {
  const candidates = collectEligibleCandidates(input);
  if (candidates.length === 0) {
    return null;
  }

  const switchMargin = input.switchMargin ?? DEFAULT_ACCOUNT_POOL_SWITCH_MARGIN;
  const scored = candidates.map((provider, index) =>
    analyzeCandidate(
      provider,
      index,
      input.model,
      input.nowMs,
      input.inFlightByInstance?.get(provider.instanceId) ?? 0,
    ),
  );

  const best = pickBestCandidate(scored, input.strategy, input.inFlightByInstance !== undefined);
  if (input.strategy === "balanced" && switchMargin > 0) {
    const requestedScore = scored.find(
      (entry) => entry.provider.instanceId === input.requestedInstanceId,
    );
    if (requestedScore !== undefined && best.score - requestedScore.score <= switchMargin) {
      return input.requestedInstanceId;
    }
  }

  return best.provider.instanceId;
}

/**
 * Turn-boundary routing for an existing thread across its account pool.
 * Preserves prompt cache on the current account unless it becomes ineligible or hits the active
 * strategy's rebalance / low-water threshold.
 */
export function pooledTurnDecision(input: SelectBestPooledInstanceInput) {
  const stay = { instanceId: input.requestedInstanceId, reason: "keep" } as const;
  const candidates = collectEligibleCandidates(input);
  if (candidates.length === 0) return stay;

  const scored = candidates.map((provider, index) =>
    analyzeCandidate(
      provider,
      index,
      input.model,
      input.nowMs,
      input.inFlightByInstance?.get(provider.instanceId) ?? 0,
    ),
  );
  const requested = scored.find((entry) => entry.provider.instanceId === input.requestedInstanceId);
  if (requested === undefined) {
    return {
      instanceId: pickBestCandidate(scored, input.strategy, false).provider.instanceId,
      reason: "ineligible",
    } as const;
  }

  const remaining = requested.bottleneckRemaining;
  const low = remaining < BALANCED_PREEMPTIVE_REMAINING_FLOOR;
  if (input.strategy === "drain_first" && remaining > LOW_WATER_REMAINING) return stay;

  // Eligibility for a handoff uses real quota. Only rank peers that clear the threshold.
  const peers = scored.filter((peer) =>
    remaining <= LOW_WATER_REMAINING
      ? peer.bottleneckRemaining > LOW_WATER_REMAINING
      : peer.bottleneckRemaining - remaining >=
        (low ? BALANCED_PREEMPTIVE_MIN_GAIN : BALANCED_REBALANCE_GAP),
  );
  const best = peers.sort(
    input.strategy === "drain_first" ? compareDrainFirst : compareBalanced,
  )[0];
  if (!best) return stay;
  return {
    instanceId: best.provider.instanceId,
    reason: low ? "low-quota" : "rebalance",
    remaining,
    targetRemaining: best.bottleneckRemaining,
  } as const;
}

export function selectPooledTurnInstance(
  input: SelectBestPooledInstanceInput & { readonly recentlySwitched?: boolean },
): ProviderInstanceId {
  const decision = pooledTurnDecision(input);
  return input.recentlySwitched && decision.reason === "rebalance"
    ? input.requestedInstanceId
    : decision.instanceId;
}

export interface ReservedDelegatedInstance {
  readonly instanceId: ProviderInstanceId;
  /** Frees the child's place once its dispatch has stored it or given up. */
  readonly release: () => void;
}

/**
 * Routes a child that named no account, and counts it on that account until `release`, so
 * dispatches racing for one parent still see each other's children. Returns null when the pool
 * has no account to offer.
 */
export function reserveDelegatedInstance(
  input: SelectBestPooledInstanceInput & {
    readonly inFlightByInstance: ReadonlyMap<ProviderInstanceId, number>;
    readonly pending?: Map<ProviderInstanceId, number>;
  },
): ReservedDelegatedInstance | null {
  const { pending = pendingDelegatedRoutes, inFlightByInstance, ...selection } = input;
  const withPending = new Map(inFlightByInstance);
  for (const [instanceId, count] of pending) {
    withPending.set(instanceId, (withPending.get(instanceId) ?? 0) + count);
  }
  // A new child keeps no session to preserve, so it takes the best account without hysteresis.
  const instanceId = selectBestPooledInstance({
    ...selection,
    inFlightByInstance: withPending,
    switchMargin: 0,
  });
  if (instanceId === null) return null;
  pending.set(instanceId, (pending.get(instanceId) ?? 0) + 1);
  let released = false;
  return {
    instanceId,
    release: () => {
      if (released) return;
      released = true;
      const count = (pending.get(instanceId) ?? 1) - 1;
      if (count > 0) pending.set(instanceId, count);
      else pending.delete(instanceId);
    },
  };
}
