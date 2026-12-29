import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { accountPoolKey } from "./accountPool.ts";

describe("accountPoolKey", () => {
  it("defaults to the driver and honors a key the driver declares", () => {
    const driver = ProviderDriverKind.make("codex");
    expect(accountPoolKey({ driver })).toBe("codex");
    expect(accountPoolKey({ driver, accountPoolKey: "codex:team" })).toBe("codex:team");
  });
});
