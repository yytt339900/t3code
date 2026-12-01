import type {
  ProviderInstanceId,
  ServerProvider,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";

export type AccountPoolStrategy = "quota_aware" | "priority";

const DEFAULT_ACCOUNT_POOL_SWITCH_MARGIN = 5;
const UNKNOWN_QUOTA_UTILIZATION = 50;
const DEFAULT_USAGE_LIMIT_COOLDOWN_MS = 15 * 60 * 1000;

const sharedAccountCooldowns = new Map<string, number>();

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

function applicableUsageWindows(
  provider: ServerProvider,
  model: string,
  nowMs: number,
): ReadonlyArray<ServerProviderUsageWindow> {
  const limits = provider.usageLimits;
  if (limits === undefined || limits.unavailable !== undefined || limits.windows.length === 0) {
    return [];
  }
  return limits.windows.filter((window) => {
    if (window.resetsAt !== undefined) {
      const resetMs = Date.parse(window.resetsAt);
      if (Number.isFinite(resetMs) && resetMs <= nowMs) {
        return false;
      }
    }
    if (window.modelIds !== undefined && window.modelIds.length > 0) {
      return window.modelIds.includes(model);
    }
    return true;
  });
}

function isProviderExhausted(
  provider: ServerProvider,
  model: string,
  nowMs: number,
  cooldowns: ReadonlyMap<string, number> = sharedAccountCooldowns,
): boolean {
  if (isAccountInCooldown(provider.instanceId, nowMs, cooldowns)) {
    return true;
  }
  if (provider.usageLimits?.zeroSpendCap === true) {
    return true;
  }
  const windows = applicableUsageWindows(provider, model, nowMs);
  return windows.some((window) => window.usedPercent >= 100);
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
  const windows = applicableUsageWindows(provider, model, nowMs);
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

export interface SelectBestPooledInstanceInput {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly requestedInstanceId: ProviderInstanceId;
  readonly model: string;
  readonly strategy: AccountPoolStrategy;
  readonly nowMs: number;
  readonly excludeInstanceIds?: ReadonlyArray<ProviderInstanceId>;
  readonly cooldowns?: ReadonlyMap<string, number>;
  readonly switchMargin?: number;
}

/**
 * Selects the optimal same-driver provider instance for a model from the account pool.
 * Returns `null` if no healthy, non-exhausted candidate is available.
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

  const candidates = input.providers.filter(
    (provider) =>
      provider.driver === requested.driver &&
      provider.enabled &&
      provider.status === "ready" &&
      !excluded.has(provider.instanceId) &&
      providerSupportsModel(provider, input.model) &&
      !isProviderExhausted(provider, input.model, input.nowMs, cooldowns),
  );

  if (candidates.length === 0) {
    return null;
  }

  if (input.strategy === "priority") {
    const requestedHealthy = candidates.find(
      (provider) => provider.instanceId === input.requestedInstanceId,
    );
    return requestedHealthy ? requestedHealthy.instanceId : candidates[0]!.instanceId;
  }

  const scored = candidates.map((provider) => ({
    provider,
    score: scoreProviderQuota(provider, input.model, input.nowMs),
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

  const requestedCandidate = scored.find(
    (entry) => entry.provider.instanceId === input.requestedInstanceId,
  );
  if (
    requestedCandidate !== undefined &&
    requestedCandidate.score.bottleneckUsedPercent - best.score.bottleneckUsedPercent <=
      switchMargin
  ) {
    return requestedCandidate.provider.instanceId;
  }

  return best.provider.instanceId;
}
