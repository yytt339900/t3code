import { IsoDateTime, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  isAccountInCooldown,
  preferPooledSubagents,
  recordAccountCooldown,
  reserveDelegatedInstance,
  selectBestPooledInstance,
  selectPooledTurnInstance,
} from "./AccountPool.ts";
import { limitFailoverCommand } from "./UsageLimitRecoveryWorker.ts";

const NOW_MS = Date.parse("2026-12-01T12:00:00.000Z");

function makeProvider(input: {
  instanceId: string;
  driver?: string;
  accountPoolKey?: string;
  enabled?: boolean;
  status?: ServerProvider["status"];
  models?: ReadonlyArray<string>;
  windows?: ReadonlyArray<ServerProviderUsageWindow>;
  unavailable?: boolean;
  hasUsageCredits?: boolean;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver ?? "claudeAgent"),
    ...(input.accountPoolKey === undefined ? {} : { accountPoolKey: input.accountPoolKey }),
    enabled: input.enabled ?? true,
    installed: true,
    version: "1.0.0",
    status: input.status ?? "ready",
    auth: { status: "authenticated" },
    checkedAt: IsoDateTime.make("2026-12-01T11:59:00.000Z"),
    models: (input.models ?? ["claude-opus-5-5"]).map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
    ...(input.windows !== undefined || input.unavailable || input.hasUsageCredits !== undefined
      ? {
          usageLimits: {
            checkedAt: IsoDateTime.make("2026-12-01T11:59:00.000Z"),
            windows: input.windows ?? [],
            ...(input.hasUsageCredits === undefined
              ? {}
              : { hasUsageCredits: input.hasUsageCredits }),
            ...(input.unavailable ? { unavailable: { reason: "probeFailed" as const } } : {}),
          },
        }
      : {}),
  };
}

function makeWindow(input: {
  id: string;
  kind: ServerProviderUsageWindow["kind"];
  usedPercent: number;
  resetsAt?: string;
  windowDurationMins?: number;
  modelIds?: ReadonlyArray<string>;
}): ServerProviderUsageWindow {
  return {
    id: input.id,
    kind: input.kind,
    label: input.id,
    usedPercent: input.usedPercent,
    ...(input.resetsAt === undefined ? {} : { resetsAt: IsoDateTime.make(input.resetsAt) }),
    ...(input.windowDurationMins === undefined
      ? {}
      : { windowDurationMins: input.windowDurationMins }),
    ...(input.modelIds === undefined ? {} : { modelIds: input.modelIds }),
  };
}

describe("AccountPool", () => {
  it.each(["balanced", "drain_first"] as const)(
    "uses Codex credits only after the pool's subscription quota (%s)",
    (strategy) => {
      const model = "gpt-6.2-sol";
      const codex = (instanceId: string, usedPercent: number, hasUsageCredits: boolean) =>
        makeProvider({
          instanceId,
          driver: "codex",
          models: [model],
          hasUsageCredits,
          windows: [makeWindow({ id: "primary", kind: "session", usedPercent })],
        });
      const main = codex("codex", 100, true);
      const backup = codex("codex-backup", 99, false);
      const exhausted = codex("codex-backup", 100, false);
      const creditOnly = {
        ...codex("codex-credit-only", 0, true),
        usageLimits: main.usageLimits && { ...main.usageLimits, windows: [] },
      };
      const input = {
        providers: [main, backup, creditOnly],
        requestedInstanceId: main.instanceId,
        model,
        strategy,
        nowMs: NOW_MS,
      };
      expect(selectBestPooledInstance(input)).toBe(backup.instanceId);
      expect(selectPooledTurnInstance(input)).toBe(backup.instanceId);
      expect(
        selectPooledTurnInstance({ ...input, providers: [codex("codex", 40, true), backup] }),
      ).toBe(main.instanceId);
      expect(selectPooledTurnInstance({ ...input, providers: [main, exhausted] })).toBe(
        main.instanceId,
      );
      expect(
        selectPooledTurnInstance({
          ...input,
          providers: [main, exhausted],
          requestedInstanceId: exhausted.instanceId,
        }),
      ).toBe(main.instanceId);
      expect(
        selectPooledTurnInstance({
          ...input,
          providers: [main, exhausted],
          requestedInstanceId: exhausted.instanceId,
          cooldowns: new Map([[main.instanceId, NOW_MS + 1000]]),
        }),
      ).toBe(exhausted.instanceId);
    },
  );

  it("picks the same-driver instance with the lowest bottleneck utilization in balanced mode", () => {
    const providers = [
      makeProvider({
        instanceId: "claudeAgent",
        windows: [
          makeWindow({ id: "five_hour", kind: "session", usedPercent: 80 }),
          makeWindow({ id: "weekly", kind: "weekly", usedPercent: 40 }),
        ],
      }),
      makeProvider({
        instanceId: "claude-team1",
        windows: [
          makeWindow({ id: "five_hour", kind: "session", usedPercent: 25 }),
          makeWindow({ id: "weekly", kind: "weekly", usedPercent: 30 }),
        ],
      }),
      makeProvider({
        instanceId: "claude-team2",
        windows: [
          makeWindow({ id: "five_hour", kind: "session", usedPercent: 10 }),
          makeWindow({ id: "weekly", kind: "weekly", usedPercent: 60 }),
        ],
      }),
    ];

    const selected = selectBestPooledInstance({
      providers,
      requestedInstanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-5-5",
      strategy: "balanced",
      nowMs: NOW_MS,
    });

    // claude-team1 bottleneck is 70% remaining, claude-team2 is 40%, claudeAgent is 20%.
    expect(selected).toBe("claude-team1");
  });

  it("prefers expiring quota over slightly higher long-lived quota in balanced mode", () => {
    const providers = [
      makeProvider({
        instanceId: "claude-expiring",
        windows: [
          makeWindow({
            id: "weekly",
            kind: "weekly",
            usedPercent: 55,
            resetsAt: "2026-12-01T14:00:00.000Z", // 2 hours left
            windowDurationMins: 10_080,
          }),
        ],
      }),
      makeProvider({
        instanceId: "claude-fresh",
        windows: [
          makeWindow({
            id: "weekly",
            kind: "weekly",
            usedPercent: 50,
            resetsAt: "2026-12-07T12:00:00.000Z", // 6 days left
            windowDurationMins: 10_080,
          }),
        ],
      }),
    ];

    const selected = selectBestPooledInstance({
      providers,
      requestedInstanceId: ProviderInstanceId.make("claude-fresh"),
      model: "claude-opus-5-5",
      strategy: "balanced",
      nowMs: NOW_MS,
      switchMargin: 0,
    });

    expect(selected).toBe("claude-expiring");
  });

  it("scores Gemini accounts independently of Antigravity's Claude and GPT allowance", () => {
    const model = "gemini-4-carbon";
    const providers = [10, 55].map((usedPercent, index) =>
      makeProvider({
        instanceId: `agy-${index}`,
        driver: "antigravity",
        models: [model],
        windows: [
          makeWindow({ id: "gemini-5h", kind: "session", usedPercent }),
          makeWindow({ id: "3p-5h", kind: "session", usedPercent: index === 0 ? 100 : 0 }),
        ],
      }),
    );
    const selected = selectBestPooledInstance({
      providers,
      requestedInstanceId: ProviderInstanceId.make("agy-1"),
      model,
      strategy: "balanced",
      nowMs: NOW_MS,
    });
    expect(selected).toBe("agy-0");
  });

  it("keeps the requested instance when within the hysteresis switch margin", () => {
    const providers = [
      makeProvider({
        instanceId: "claudeAgent",
        windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: 24 })],
      }),
      makeProvider({
        instanceId: "claude-team1",
        windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: 20 })],
      }),
    ];

    const selected = selectBestPooledInstance({
      providers,
      requestedInstanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-5-5",
      strategy: "balanced",
      nowMs: NOW_MS,
    });

    expect(selected).toBe("claudeAgent");
  });

  it("preserves prompt cache on balanced turns until low quota or a large rebalance gap", () => {
    const pick = (usedA: number, usedB: number, recentlySwitched = false) =>
      selectPooledTurnInstance({
        recentlySwitched,
        providers: [
          makeProvider({
            instanceId: "claude-a",
            windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: usedA })],
          }),
          makeProvider({
            instanceId: "claude-b",
            windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: usedB })],
          }),
        ],
        requestedInstanceId: ProviderInstanceId.make("claude-a"),
        model: "claude-opus-5-5",
        strategy: "balanced",
        nowMs: NOW_MS,
      });

    expect(pick(45, 21)).toBe("claude-a");
    expect(pick(45, 20)).toBe("claude-b");
    expect(pick(45, 20, true)).toBe("claude-a");
    expect(pick(80, 70)).toBe("claude-a");
    expect(pick(85, 76)).toBe("claude-a");
    expect(pick(85, 75, true)).toBe("claude-b");
    expect(pick(95, 94, true)).toBe("claude-b");
    expect(pick(96, 95)).toBe("claude-a");
  });

  it("prefers delegation only for an unpinned pool with several usable accounts for this project and model", () => {
    const parent = makeProvider({ instanceId: "claudeAgent" });
    const peer = makeProvider({ instanceId: "peer" });
    const projectId = ProjectId.make("project:test");
    const settings = {
      accountPoolEnabled: true,
      accountPoolPinnedInstances: {},
      projectSettingsOverrides: {},
      providerInstances: { [peer.instanceId]: { driver: peer.driver, enabled: true } },
    };
    const input = {
      providers: [parent, peer],
      requestedInstanceId: parent.instanceId,
      model: "claude-opus-5-5",
      nowMs: NOW_MS,
    };
    expect(preferPooledSubagents(settings, projectId, input)).toBe(true);
    expect(
      preferPooledSubagents({ ...settings, accountPoolEnabled: false }, projectId, input),
    ).toBe(false);
    expect(
      preferPooledSubagents(
        { ...settings, accountPoolPinnedInstances: { claudeAgent: peer.instanceId } },
        projectId,
        input,
      ),
    ).toBe(false);
    expect(
      preferPooledSubagents(
        {
          ...settings,
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [peer.instanceId]: { enabled: false } } },
          },
        },
        projectId,
        input,
      ),
    ).toBe(false);
    for (const unavailable of [
      { ...peer, models: [] },
      { ...peer, accountPoolKey: "other" },
      makeProvider({
        instanceId: "peer",
        windows: [makeWindow({ id: "session", kind: "session", usedPercent: 100 })],
      }),
    ]) {
      expect(
        preferPooledSubagents(settings, projectId, { ...input, providers: [parent, unavailable] }),
      ).toBe(false);
    }
  });

  it("bounds reset preference and compares the raw gap before ranking eligible peers", () => {
    const provider = (instanceId: string, usedPercent: number, resetsAt?: string) =>
      makeProvider({
        instanceId,
        windows: [
          makeWindow({
            id: "five_hour",
            kind: "session",
            usedPercent,
            ...(resetsAt ? { resetsAt } : {}),
          }),
        ],
      });
    const active = provider("active", 58, "2026-12-01T13:10:00.000Z");
    const fresh = provider("fresh", 0);
    const input = {
      providers: [active, fresh],
      requestedInstanceId: active.instanceId,
      strategy: "balanced" as const,
      model: "claude-opus-5-5",
      nowMs: NOW_MS,
      switchMargin: 0,
    };
    expect(selectBestPooledInstance(input)).toBe(fresh.instanceId);
    expect(selectPooledTurnInstance(input)).toBe(fresh.instanceId);
    const eligible = provider("eligible", 33);
    const expiring = provider("expiring", 34, "2026-12-01T12:01:00.000Z");
    expect(selectPooledTurnInstance({ ...input, providers: [active, expiring, eligible] })).toBe(
      eligible.instanceId,
    );
  });

  it("drains active lowest-remaining accounts before touching fresh accounts in drain_first mode", () => {
    const providers = [
      makeProvider({
        instanceId: "claude-fresh",
        windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: 0 })],
      }),
      makeProvider({
        instanceId: "claude-mid",
        windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: 40 })],
      }),
      makeProvider({
        instanceId: "claude-low",
        windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: 80 })],
      }),
      makeProvider({
        instanceId: "claude-below-floor",
        windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: 97 })],
      }),
    ];

    const selected = selectBestPooledInstance({
      providers,
      requestedInstanceId: ProviderInstanceId.make("claude-fresh"),
      model: "claude-opus-5-5",
      strategy: "drain_first",
      nowMs: NOW_MS,
    });

    // claude-low (20% left) is activated and above the 5% floor, beating mid (60%), fresh (100%), and below-floor (3%).
    expect(selected).toBe("claude-low");
  });

  it("prioritizes an account with an imminent reset in drain_first mode", () => {
    const providers = [
      makeProvider({
        instanceId: "claude-lower",
        windows: [
          makeWindow({
            id: "five_hour",
            kind: "session",
            usedPercent: 75,
            resetsAt: "2026-12-01T16:30:00.000Z", // 4.5h left
            windowDurationMins: 300,
          }),
        ],
      }),
      makeProvider({
        instanceId: "claude-expiring",
        windows: [
          makeWindow({
            id: "five_hour",
            kind: "session",
            usedPercent: 60,
            resetsAt: "2026-12-01T12:45:00.000Z", // 45m left (< 2h imminent)
            windowDurationMins: 300,
          }),
        ],
      }),
    ];

    const selected = selectBestPooledInstance({
      providers,
      requestedInstanceId: ProviderInstanceId.make("claude-lower"),
      model: "claude-opus-5-5",
      strategy: "drain_first",
      nowMs: NOW_MS,
    });

    expect(selected).toBe("claude-expiring");
  });

  it("keeps cache sticky on drain_first turns until the 5% low-water floor, then switches", () => {
    const pick = (usedA: number, usedB: number) =>
      selectPooledTurnInstance({
        providers: [
          makeProvider({
            instanceId: "claude-a",
            windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: usedA })],
          }),
          makeProvider({
            instanceId: "claude-b",
            windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: usedB })],
          }),
        ],
        requestedInstanceId: ProviderInstanceId.make("claude-a"),
        model: "claude-opus-5-5",
        strategy: "drain_first",
        nowMs: NOW_MS,
      });

    // 10% remaining (> 5% floor): stay on claude-a even though claude-b has 95%.
    expect(pick(90, 5)).toBe("claude-a");
    // 5% remaining (<= 5% floor): preemptively switch to claude-b before hitting 429.
    expect(pick(95, 5)).toBe("claude-b");
  });

  it("counts the runs an account already carries, so a parent's children spread over equal quota", () => {
    const providers = ["claudeAgent", "claude-team1", "claude-team2"].map((instanceId) =>
      makeProvider({
        instanceId,
        windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: 20 })],
      }),
    );
    const select = (inFlight: ReadonlyArray<[string, number]>) =>
      selectBestPooledInstance({
        providers,
        requestedInstanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5-5",
        strategy: "balanced",
        nowMs: NOW_MS,
        switchMargin: 0,
        inFlightByInstance: new Map(
          inFlight.map(([instanceId, runs]) => [ProviderInstanceId.make(instanceId), runs]),
        ),
      });

    // The parent's own run sits on "claudeAgent".
    expect(select([["claudeAgent", 1]])).toBe("claude-team1");
    expect(
      select([
        ["claudeAgent", 1],
        ["claude-team1", 1],
      ]),
    ).toBe("claude-team2");
    expect(
      select([
        ["claudeAgent", 1],
        ["claude-team1", 1],
        ["claude-team2", 1],
      ]),
    ).toBe("claudeAgent");
  });

  it("keeps a quota lead worth more than the children it carries", () => {
    const providers = [
      makeProvider({
        instanceId: "claudeAgent",
        windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: 10 })],
      }),
      makeProvider({
        instanceId: "claude-team1",
        windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: 45 })],
      }),
    ];
    const select = (runsOnLead: number) =>
      selectBestPooledInstance({
        providers,
        requestedInstanceId: ProviderInstanceId.make("claude-team1"),
        model: "claude-opus-5-5",
        strategy: "balanced",
        nowMs: NOW_MS,
        switchMargin: 0,
        inFlightByInstance: new Map([[ProviderInstanceId.make("claudeAgent"), runsOnLead]]),
      });

    // Three children leave the lead 5 points ahead; a fourth spends it.
    expect(select(3)).toBe("claudeAgent");
    expect(select(4)).toBe("claude-team1");
  });

  it("spreads children over accounts whose quota is unknown", () => {
    const providers = ["claudeAgent", "claude-team1", "claude-team2"].map((instanceId) =>
      makeProvider({ instanceId }),
    );

    const selected = selectBestPooledInstance({
      providers,
      requestedInstanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-5-5",
      strategy: "balanced",
      nowMs: NOW_MS,
      switchMargin: 0,
      inFlightByInstance: new Map([
        [ProviderInstanceId.make("claudeAgent"), 2],
        [ProviderInstanceId.make("claude-team1"), 1],
      ]),
    });

    expect(selected).toBe("claude-team2");
  });

  it("overflows parallel subagent fan-out in drain_first mode once projected remaining hits the buffer", () => {
    const a = ProviderInstanceId.make("claude-a");
    const b = ProviderInstanceId.make("claude-b");
    const c = ProviderInstanceId.make("claude-c");
    const providers = [
      makeProvider({
        instanceId: "claude-a",
        windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: 70 })], // 30% left
      }),
      makeProvider({
        instanceId: "claude-b",
        windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: 30 })], // 70% left (activated)
      }),
      makeProvider({
        instanceId: "claude-c",
        windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: 0 })], // 100% left (fresh)
      }),
    ];
    const pending = new Map<ProviderInstanceId, number>();
    const route = () =>
      reserveDelegatedInstance({
        providers,
        requestedInstanceId: a,
        model: "claude-opus-5-5",
        strategy: "drain_first",
        nowMs: NOW_MS,
        // Parent occupies 1 slot on claude-a -> projected 20% (> 15% buffer).
        inFlightByInstance: new Map([[a, 1]]),
        pending,
      });

    // First child still fits comfortably on claude-a (projected 20% > 15%).
    expect(route()?.instanceId).toBe(a);
    // Second child sees claude-a at projected 10% (<= 15%), so it overflows to activated claude-b.
    expect(route()?.instanceId).toBe(b);
    // Next children keep draining claude-b while its projected remaining stays > 15%, without touching fresh claude-c.
    expect(route()?.instanceId).toBe(b);
    expect(route()?.instanceId).toBe(b);
    expect(route()?.instanceId).toBe(b);
    expect(route()?.instanceId).toBe(b);
    // Once claude-b drops to projected 20% -> 10% (<= 15%), fan-out overflows to fresh claude-c.
    expect(route()?.instanceId).toBe(b);
    expect(route()?.instanceId).toBe(c);
  });

  it("holds a routed child's place until released, so dispatches racing for one parent spread", () => {
    const lead = ProviderInstanceId.make("claudeAgent");
    const other = ProviderInstanceId.make("claude-team1");
    const providers = [lead, other].map((instanceId) =>
      makeProvider({
        instanceId,
        windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: 20 })],
      }),
    );
    const pending = new Map<ProviderInstanceId, number>();
    const route = () =>
      reserveDelegatedInstance({
        providers,
        requestedInstanceId: lead,
        model: "claude-opus-5-5",
        strategy: "balanced",
        nowMs: NOW_MS,
        inFlightByInstance: new Map([[lead, 1]]),
        pending,
      });

    const first = route()!;
    expect(first.instanceId).toBe(other);
    // No record lists the first child yet; the second dispatch still sees it.
    expect(route()!.instanceId).toBe(lead);
    expect(route()!.instanceId).toBe(other);
    first.release();
    first.release();
    expect(route()!.instanceId).toBe(other);
    expect([...pending]).toEqual([
      [other, 2],
      [lead, 1],
    ]);

    const exhausted = providers.map((provider) => ({
      ...provider,
      usageLimits: {
        ...provider.usageLimits!,
        windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: 100 })],
      },
    }));
    // Nothing to route reserves nothing.
    const idle = new Map<ProviderInstanceId, number>();
    expect(
      reserveDelegatedInstance({
        providers: exhausted,
        requestedInstanceId: lead,
        model: "claude-opus-5-5",
        strategy: "balanced",
        nowMs: NOW_MS,
        inFlightByInstance: new Map(),
        pending: idle,
      }),
    ).toBeNull();
    expect(idle.size).toBe(0);
  });

  it("skips exhausted (100%) and cooled-down accounts and fails over to the next healthy account", () => {
    const cooldowns = new Map<string, number>();
    recordAccountCooldown({
      instanceId: ProviderInstanceId.make("claude-team1"),
      resetAtIso: "2026-12-01T14:00:00.000Z",
      nowMs: NOW_MS,
      cooldowns,
    });
    expect(isAccountInCooldown(ProviderInstanceId.make("claude-team1"), NOW_MS, cooldowns)).toBe(
      true,
    );

    const providers = [
      makeProvider({
        instanceId: "claudeAgent",
        windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: 100 })],
      }),
      makeProvider({
        instanceId: "claude-team1",
        windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: 10 })],
      }),
      makeProvider({
        instanceId: "claude-team2",
        windows: [
          makeWindow({ id: "five_hour", kind: "session", usedPercent: 45 }),
          makeWindow({ id: "other_models", kind: "weekly", usedPercent: 100, modelIds: [] }),
        ],
      }),
    ];

    const selected = selectBestPooledInstance({
      providers,
      requestedInstanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-5-5",
      strategy: "balanced",
      nowMs: NOW_MS,
      cooldowns,
    });

    expect(selected).toBe("claude-team2");
  });

  it("respects excludeInstanceIds during failover and returns null if all accounts are exhausted", () => {
    const providers = [
      makeProvider({
        instanceId: "codex",
        driver: "codex",
        models: ["gpt-6.2-sol"],
        windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: 50 })],
      }),
      makeProvider({
        instanceId: "codex-ut",
        driver: "codex",
        models: ["gpt-6.2-sol"],
        windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: 100 })],
      }),
    ];

    const selected = selectBestPooledInstance({
      providers,
      requestedInstanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.2-sol",
      strategy: "balanced",
      nowMs: NOW_MS,
      excludeInstanceIds: [ProviderInstanceId.make("codex")],
    });

    expect(selected).toBeNull();
  });

  it.each(["balanced", "drain_first"] as const)(
    "never moves work between providers in different account pools, even on a shared model slug (%s)",
    (strategy) => {
      // ZCode and Qwen share the acpRegistry driver; "default" is the slug every ACP agent falls back to.
      const zcode = makeProvider({
        instanceId: "zcode",
        driver: "acpRegistry",
        accountPoolKey: "acpRegistry:instance:zcode",
        models: ["default"],
        windows: [makeWindow({ id: "session", kind: "session", usedPercent: 97 })],
      });
      const qwen = makeProvider({
        instanceId: "acpRegistry_qwen_code",
        driver: "acpRegistry",
        accountPoolKey: "acpRegistry:agent:qwen-code",
        models: ["default"],
        windows: [makeWindow({ id: "session", kind: "session", usedPercent: 0 })],
      });
      const input = {
        providers: [zcode, qwen],
        requestedInstanceId: zcode.instanceId,
        model: "default",
        strategy,
        nowMs: NOW_MS,
      };
      expect(selectPooledTurnInstance(input)).toBe(zcode.instanceId);
      expect(selectBestPooledInstance({ ...input, switchMargin: 0 })).toBe(zcode.instanceId);
      expect(
        selectBestPooledInstance({
          ...input,
          excludeInstanceIds: [zcode.instanceId],
          switchMargin: 0,
        }),
      ).toBeNull();
    },
  );

  it("pools instances that declare the same account pool key", () => {
    const account = (instanceId: string, usedPercent: number) =>
      makeProvider({
        instanceId,
        driver: "acpRegistry",
        accountPoolKey: "acpRegistry:agent:qwen-code",
        models: ["qwen4-max(openai)"],
        windows: [makeWindow({ id: "session", kind: "session", usedPercent })],
      });
    const worn = account("qwen-a", 97);
    const fresh = account("qwen-b", 0);

    expect(
      selectPooledTurnInstance({
        providers: [worn, fresh],
        requestedInstanceId: worn.instanceId,
        model: "qwen4-max(openai)",
        strategy: "drain_first",
        nowMs: NOW_MS,
      }),
    ).toBe(fresh.instanceId);
  });

  it("ignores windows whose resetsAt is already in the past and ignores other drivers", () => {
    const providers = [
      makeProvider({
        instanceId: "codex",
        driver: "codex",
        models: ["gpt-6.2-sol"],
        windows: [
          makeWindow({
            id: "five_hour",
            kind: "session",
            usedPercent: 100,
            resetsAt: "2026-12-01T11:30:00.000Z",
          }),
        ],
      }),
      makeProvider({
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        models: ["gpt-6.2-sol"],
        windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: 0 })],
      }),
    ];

    const selected = selectBestPooledInstance({
      providers,
      requestedInstanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.2-sol",
      strategy: "balanced",
      nowMs: NOW_MS,
    });

    expect(selected).toBe("codex");
  });

  it("produces an immediate failover dispatch command when a thread hits usage_limit and a peer account is available", () => {
    const cooldowns = new Map<string, number>();
    const providers = [
      makeProvider({
        instanceId: "claudeAgent",
        windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: 95 })],
      }),
      makeProvider({
        instanceId: "claude-team1",
        windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: 15 })],
      }),
    ];

    const command = limitFailoverCommand({
      thread: {
        id: ThreadId.make("thread-failover-1"),
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        status: "failed",
        lastErrorClass: "usage_limit",
        latestRunId: RunId.make("run-1"),
        usageLimitResetAt: IsoDateTime.make("2026-12-01T15:00:00.000Z"),
        archivedAt: null,
        settledOverride: null,
        pendingRuntimeRequest: null,
        latestRunCompletedAt: DateTime.makeUnsafe("2026-12-01T11:59:30.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-12-01T11:59:30.000Z"),
        limitRecovery: null,
        snoozedUntil: null,
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-5-5",
          options: [{ id: "effort", value: "high" }],
        },
      },
      providers,
      strategy: "balanced",
      nowMs: NOW_MS,
      cooldowns,
    });

    expect(command).not.toBeNull();
    expect(command?.type).toBe("message.dispatch");
    expect(command?.modelSelection?.instanceId).toBe("claude-team1");
    expect(command?.modelSelection?.model).toBe("claude-opus-5-5");
    expect(command?.modelSelection?.options).toEqual([{ id: "effort", value: "high" }]);
    expect(command?.usageLimitContinuationOfRunId).toBe("run-1");
    expect(isAccountInCooldown(ProviderInstanceId.make("claudeAgent"), NOW_MS, cooldowns)).toBe(
      true,
    );
  });
});
