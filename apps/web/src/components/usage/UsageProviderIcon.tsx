import type { UsageProviderKind } from "@t3tools/contracts/usage";
import { cn } from "~/lib/utils";

import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { PROVIDER_PRESENTATION } from "./usageProviders";

// ACP Registry artwork from glm-acp-agent.svg (Z.ai) and qwen-code.svg.
const USAGE_BRAND_ICONS = {
  zcode: {
    viewBox: "0 0 16 16",
    path: "M8.07 1.333L6.618 3.302H.435L1.887 1.333h6.184zM15.503 12.699L14.052 14.667h-6.161l1.449-1.968h6.163zM16 1.333L6.176 14.667H0L9.824 1.333H16z",
    fillRule: "evenodd",
  },
  qwen: {
    viewBox: "0 0 141.38 140",
    path: "m140.93 85-16.35-28.33-1.93-3.34 8.66-15a3.323 3.323 0 0 0 0-3.34l-9.62-16.67c-.3-.51-.72-.93-1.22-1.22s-1.07-.45-1.67-.45H82.23l-8.66-15a3.33 3.33 0 0 0-2.89-1.67H51.43c-.59 0-1.17.16-1.66.45-.5.29-.92.71-1.22 1.22L32.19 29.98l-1.92 3.33H12.96c-.59 0-1.17.16-1.66.45-.5.29-.93.71-1.22 1.22L.45 51.66a3.323 3.323 0 0 0 0 3.34l18.28 31.67-8.66 15a3.32 3.32 0 0 0 0 3.34l9.62 16.67c.3.51.72.93 1.22 1.22s1.07.45 1.67.45h36.56l8.66 15a3.35 3.35 0 0 0 2.89 1.67h19.25a3.34 3.34 0 0 0 2.89-1.67l18.28-31.67h17.32c.6 0 1.17-.16 1.67-.45s.92-.71 1.22-1.22l9.62-16.67a3.323 3.323 0 0 0 0-3.34ZM51.44 3.33 61.07 20l-9.63 16.66h76.98l-9.62 16.66H45.67l-11.54-20zM57.21 120H22.58l9.63-16.67h19.25l-38.5-66.67h19.25l9.62 16.67L68.78 100l-11.55 20Zm61.59-33.34-9.62-16.67-38.49 66.67-9.63-16.67 9.63-16.66 26.94-46.67h23.1l17.32 30z",
    fillRule: "nonzero",
  },
} as const;

export function UsageProviderIcon({
  provider,
  className,
}: {
  readonly provider: UsageProviderKind;
  readonly className: string;
}) {
  if (provider === "zcode" || provider === "qwen") {
    const { viewBox, path, fillRule } = USAGE_BRAND_ICONS[provider];
    return (
      <svg aria-hidden className={cn("shrink-0", className)} viewBox={viewBox} fill="currentColor">
        <path d={path} fillRule={fillRule} />
      </svg>
    );
  }

  const { driverKind, label } = PROVIDER_PRESENTATION[provider];
  return (
    <ProviderInstanceIcon driverKind={driverKind} displayName={label} iconClassName={className} />
  );
}
