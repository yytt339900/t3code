import type { ServerProvider } from "@t3tools/contracts/server";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { msg, mSource } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;

/** Surface proactive renewal prompts in Settings and Usage Limits within 7 days of expiry. */
const PROVIDER_AUTH_EXPIRING_SOON_MS = 7 * DAY_MS;
/** Surface a dismissible Chat banner warning within 3 days of expiry. */
const PROVIDER_AUTH_URGENT_EXPIRY_MS = 3 * DAY_MS;

export interface ProviderAuthExpiry {
  readonly expiresAt: string;
  readonly expiresAtMs: number;
  readonly remainingMs: number;
  readonly isExpired: boolean;
  readonly isExpiringSoon: boolean;
  readonly isUrgent: boolean;
}

export function getProviderAuthExpiry(
  auth: Pick<ServerProvider["auth"], "status" | "expiresAt"> | undefined,
  now: number = Date.now(),
): ProviderAuthExpiry | null {
  if (!auth || auth.status !== "authenticated" || !auth.expiresAt) return null;
  const expiresAtMs = Date.parse(auth.expiresAt);
  if (!Number.isFinite(expiresAtMs)) return null;
  const remainingMs = expiresAtMs - now;
  return {
    expiresAt: auth.expiresAt,
    expiresAtMs,
    remainingMs,
    isExpired: remainingMs <= 0,
    isExpiringSoon: remainingMs <= PROVIDER_AUTH_EXPIRING_SOON_MS,
    isUrgent: remainingMs <= PROVIDER_AUTH_URGENT_EXPIRY_MS,
  };
}

export function formatProviderAuthExpiry(
  expiry: ProviderAuthExpiry,
  resolve: MessageResolver = mSource,
): string {
  if (expiry.isExpired) return resolve(msg("Sign-in expired"));
  const duration = formatDuration(expiry.remainingMs, resolve);
  return resolve(msg`Sign-in expires in ${{ duration }}`);
}

export function formatProviderAuthExpiryShort(
  expiry: ProviderAuthExpiry,
  resolve: MessageResolver = mSource,
): string {
  if (expiry.isExpired) return resolve(msg("Expired"));
  const duration = formatDuration(expiry.remainingMs, resolve);
  return resolve(msg`Expires in ${{ duration }}`);
}
