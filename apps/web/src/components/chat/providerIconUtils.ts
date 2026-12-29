import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  resolveModelDisplayName,
  resolveModelShortName,
} from "@t3tools/client-runtime/provider-clients";

export type ModelEsque = {
  slug: string;
  name: string;
  shortName?: string | undefined;
  subProvider?: string | undefined;
  aliases?: ReadonlyArray<string> | undefined;
  isDefault?: boolean | undefined;
  badge?: "new" | undefined;
  isLegacy?: boolean | undefined;
  notice?: string | undefined;
  isUnavailable?: boolean | undefined;
};

export function getDisplayModelName(
  model: ModelEsque,
  options?: { preferShortName?: boolean },
): string {
  return resolveModelDisplayName(model, options);
}

export function getTriggerDisplayModelName(
  model: ModelEsque,
  driverKind: ProviderDriverKind | null | undefined,
): string {
  const shortName = resolveModelShortName(model, driverKind);
  return resolveModelDisplayName({ ...model, shortName }, { preferShortName: true });
}
