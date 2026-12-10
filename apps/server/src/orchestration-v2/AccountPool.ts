import type { ProviderInstanceId, ServerProvider } from "@t3tools/contracts";

import { applicableUsageWindows, exhaustedUsageWindow } from "@t3tools/shared/usageLimits";

export type AccountPoolStrategy = "quota_aware" | "priority";

const DEFAULT_ACCOUNT_POOL_SWITCH_MARGIN = 5;
const UNKNOWN_QUOTA_UTILIZATION = 50;
const DEFAULT_USAGE_LIMIT_COOLDOWN_MS = 15 * 60 * 1000;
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

function providerSupportsModel(provider: ServerProvider, model: string): boolean {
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

interface ProviderQuotaScore {
  readonly bottleneckUsedPercent: number;
  readonly averageUsedPercent: number;
}

function scoreProviderQuota(
  provider: ServerProvider,
  model: string,
  nowMs: number,
): ProviderQuotaScore {
  const windows = provider.usageLimits?.unavailable
    ? []
    : applicableUsageWindows(provider, nowMs, model);
  if (windows.length === 0) {
    return {
      bottleneckUsedPercent: UNKNOWN_QUOTA_UTILIZATION,
      averageUsedPercent: UNKNOWN_QUOTA_UTILIZATION,
    };
  }
  let maxUsed = 0;
  let sumUsed = 0;
  for (const window of windows) {
    if (window.usedPercent > maxUsed) {
      maxUsed = window.usedPercent;
    }
    sumUsed += window.usedPercent;
  }
  return {
    bottleneckUsedPercent: maxUsed,
    averageUsedPercent: sumUsed / windows.length,
  };
}

function withInFlightLoad(score: ProviderQuotaScore, inFlightRuns: number): ProviderQuotaScore {
  if (inFlightRuns === 0) return score;
  const load = inFlightRuns * IN_FLIGHT_RUN_USED_PERCENT;
  return {
    bottleneckUsedPercent: score.bottleneckUsedPercent + load,
    averageUsedPercent: score.averageUsedPercent + load,
  };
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
  readonly keepRequested?: boolean;
  /** Runs each instance already carries, which the reported quota does not reflect yet. */
  readonly inFlightByInstance?: ReadonlyMap<ProviderInstanceId, number>;
}

/**
 * Selects the optimal same-driver provider instance for a model from the account pool.
 * Codex candidates with usable credit are considered after subscription quota.
 */
export function selectBestPooledInstance(
  input: SelectBestPooledInstanceInput,
): ProviderInstanceId | null {
  const requested = input.providers.find(
    (provider) => provider.instanceId === input.requestedInstanceId,
  );
  if (requested === undefined) {
    return null;
  }

  const excluded = new Set<string>(input.excludeInstanceIds ?? []);
  const cooldowns = input.cooldowns ?? sharedAccountCooldowns;
  const switchMargin = input.switchMargin ?? DEFAULT_ACCOUNT_POOL_SWITCH_MARGIN;

  const subscriptions: ServerProvider[] = [];
  const credits: ServerProvider[] = [];
  for (const provider of input.providers) {
    if (
      provider.driver !== requested.driver ||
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
  const candidates = subscriptions.length > 0 ? subscriptions : credits;

  if (candidates.length === 0) {
    return null;
  }

  const requestedCandidate = candidates.find(
    (provider) => provider.instanceId === input.requestedInstanceId,
  );
  if (input.strategy === "priority") return (requestedCandidate ?? candidates[0]!).instanceId;
  if (input.keepRequested && requestedCandidate) return requestedCandidate.instanceId;

  const scored = candidates.map((provider) => ({
    provider,
    score: withInFlightLoad(
      scoreProviderQuota(provider, input.model, input.nowMs),
      input.inFlightByInstance?.get(provider.instanceId) ?? 0,
    ),
  }));

  let best = scored[0]!;
  for (let i = 1; i < scored.length; i += 1) {
    const candidate = scored[i]!;
    if (
      candidate.score.bottleneckUsedPercent < best.score.bottleneckUsedPercent ||
      (candidate.score.bottleneckUsedPercent === best.score.bottleneckUsedPercent &&
        candidate.score.averageUsedPercent < best.score.averageUsedPercent)
    ) {
      best = candidate;
    }
  }

  const requestedScore = scored.find((entry) => entry.provider === requestedCandidate)?.score;
  if (
    requestedScore !== undefined &&
    requestedScore.bottleneckUsedPercent - best.score.bottleneckUsedPercent <= switchMargin
  ) {
    return input.requestedInstanceId;
  }

  return best.provider.instanceId;
}

export function selectPooledCodexTurnInstance(
  input: SelectBestPooledInstanceInput,
): ProviderInstanceId {
  const requested = input.providers.find(
    (provider) => provider.instanceId === input.requestedInstanceId,
  );
  if (requested?.driver !== "codex") return input.requestedInstanceId;
  return selectBestPooledInstance({ ...input, keepRequested: true }) ?? input.requestedInstanceId;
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
