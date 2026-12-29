import type { ServerProvider } from "@t3tools/contracts/server";

/** The pool an instance belongs to. It is also the key of `accountPoolPinnedInstances`. */
export function accountPoolKey(
  provider: Pick<ServerProvider, "driver" | "accountPoolKey">,
): string {
  return provider.accountPoolKey ?? provider.driver;
}
