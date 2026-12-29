// oxlint-disable effecttsgo/node-builtin-import -- the fixture provisions two local Replay accounts.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "A new thread keeps the account chosen by the pool for its follow-up",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("pooled-accounts");
    const settingsPath = NodePath.join(T3_HOME, "userdata/settings.json");
    const original = await NodeFSP.readFile(settingsPath, "utf8");
    const settings = JSON.parse(original);
    const routed = ProviderInstanceId.make("replay-team");
    settings.providerInstances[routed] = {
      ...settings.providerInstances.devReplay,
      displayName: "Replay Team",
    };
    settings.accountPoolEnabled = true;
    try {
      await NodeFSP.writeFile(settingsPath, JSON.stringify(settings));
      await t3.open();
      await screen.getByRole("button", "New thread in pooled-accounts", { exact: true }).tap();
      await browser.locator("[data-chat-provider-model-picker]").tap();
      await screen.getByPlaceholder("Search models...").fill("Multi turn");
      await screen
        .getByRole("option", /^Multi turn/)
        .first()
        .tap();
      await browser.keyboard.press("Escape");
      // Force a different launch account without depending on live quota readings.
      await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl);
          yield* client["server.updateSettings"]({
            patch: { accountPoolPinnedInstances: { acpRegistry: routed } },
          });
        }).pipe(Effect.scoped),
      );
      const composer = screen.getByRole("textbox");
      const send = async (prompt: string) => {
        await composer.fill(prompt);
        await composer.press("Enter");
      };
      await send("First pooled turn");
      await screen.getByText("first fixture turn complete", { exact: false }).waitFor();
      const { cli } = makeState(T3_HOME);
      const account = async () => {
        const listed = await runPromise(cli(["thread", "list", "--project", project, "--json"]));
        return (JSON.parse(listed.stdout) as Array<{ providerInstanceId: string }>)[0]
          ?.providerInstanceId;
      };
      expect(await account()).toBe(routed);
      await app.screenshot("pooled-first-turn");
      await expect(screen.getByText("Context handoff pending", { exact: true })).not.toBeVisible();
      await send("Continue on the same account");
      await screen.getByText("second fixture turn complete", { exact: false }).waitFor();
      expect(await account()).toBe(routed);
    } finally {
      await NodeFSP.writeFile(settingsPath, original);
    }
  },
);
