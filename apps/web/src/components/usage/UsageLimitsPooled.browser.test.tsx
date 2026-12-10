import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const checkedAt = "2026-10-25T16:00:00.000Z";

function managedChatGpt(instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
    },
  };
}

describe("UsageLimitsPooled ChatGPT usage card", () => {
  it("names the managed connections it covers", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedChatGpt("chatgpt_work", "ChatGPT Work"),
              managedChatGpt("chatgpt_personal", "ChatGPT Personal"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByText("ChatGPT Work on Desk, ChatGPT Personal on Desk"))
      .toBeVisible();
    await expect
      .element(screen.getByText("View usage in ChatGPT with your connected account."))
      .toBeVisible();
  });
});

describe("UsageLimitsPooled next refill", () => {
  it("skips elapsed resets while waiting for refreshed account data", async () => {
    function account(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
      return {
        ...managedChatGpt(instanceId, instanceId),
        usageLimits: {
          checkedAt,
          windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent, resetsAt }],
        },
      };
    }
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              account("Work", 20, "2026-10-25T17:00:00.000Z"),
              account("Personal", 60, "2026-10-25T18:00:00.000Z"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T17:30:00Z")} />,
    );
    await expect.element(screen.getByText("↻ +30%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("↻ +30% in 30m")).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText(/^↻ \+\d+%$/)).not.toBeInTheDocument();
  });
});

describe("UsageLimitsPooled HTTP quota pools", () => {
  it("renders ZCode HTTP quotas with the same pooled cards, pace mark, and popover as native providers", async () => {
    const antigravity: ServerProvider = {
      ...managedChatGpt("antigravity", "Antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "5-hour · Gemini",
            usedPercent: 22,
            resetsAt: "2026-10-25T17:12:00.000Z",
            windowDurationMins: 300,
          },
        ],
      },
    };
    const zcodeInstance: ServerProvider = {
      ...managedChatGpt("zcode", "ZCode"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageLimits: undefined,
    };
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [antigravity, zcodeInstance],
            usageLimitSources: [
              {
                id: UsageLimitSourceId.make("http-127.0.0.1-47911"),
                kind: "http" as const,
                label: "ZCode",
                checkedAt,
                accounts: [],
                quotaAccounts: [
                  {
                    id: "zcode",
                    label: "ZCode · GLM Coding Plan Lite",
                    providerInstanceId: ProviderInstanceId.make("zcode"),
                    windows: [
                      {
                        id: "5h",
                        kind: "session" as const,
                        label: "5-hour",
                        usedPercent: 100,
                        resetsAt: "2026-10-25T17:02:00.000Z",
                        windowDurationMins: 300,
                      },
                      {
                        id: "1w",
                        kind: "weekly" as const,
                        label: "Weekly",
                        usedPercent: 24,
                        resetsAt: "2026-10-26T15:35:00.000Z",
                        windowDurationMins: 10_080,
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    const headings = Array.from(screen.container.querySelectorAll("h2")).map((node) =>
      node.textContent?.trim(),
    );
    expect(headings).toEqual(["Antigravity", "ZCode"]);
    await expect.element(screen.getByText("5-hour")).toBeVisible();
    await expect.element(screen.getByText("Weekly")).toBeVisible();
    await expect.element(screen.getByText("0%", { exact: true }).first()).toBeVisible();
    await expect.element(screen.getByText("76%", { exact: true }).first()).toBeVisible();

    const weeklyBar = screen.getByRole("button", { name: /ZCode: 76% left/ });
    await weeklyBar.click();
    await expect.element(screen.getByText("GLM Coding Plan Lite")).toBeVisible();
    await expect.element(screen.getByText("14% left by now")).toBeVisible();
  });

  it("renders an expired HTTP quota account as a card with a sign-in action", async () => {
    const qwenInstance: ServerProvider = {
      ...managedChatGpt("acpRegistry_qwen_code", "Qwen Code"),
      driver: ProviderDriverKind.make("acpRegistry"),
      usageLimits: undefined,
    };
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [qwenInstance],
            usageLimitSources: [
              {
                id: UsageLimitSourceId.make("http-qwen"),
                kind: "http" as const,
                label: "Qwen Code",
                checkedAt,
                accounts: [],
                quotaAccounts: [
                  {
                    id: "qwen",
                    label: "Qwen · Token Plan",
                    providerInstanceId: ProviderInstanceId.make("acpRegistry_qwen_code"),
                    windows: [],
                    reauth: { reason: "Session expired." },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect.element(screen.getByRole("heading", { name: "Qwen Code" })).toBeVisible();
    await expect.element(screen.getByText("Sign-in expired")).toBeVisible();
    await expect.element(screen.getByText("Session expired.")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Sign in again" })).toBeVisible();
  });
});
