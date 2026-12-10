import {
  IsoDateTime,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  isAccountInCooldown,
  recordAccountCooldown,
  reserveDelegatedInstance,
  selectBestPooledInstance,
  selectPooledCodexTurnInstance,
} from "./AccountPool.ts";
import { limitFailoverCommand } from "./UsageLimitRecoveryWorker.ts";

const NOW_MS = Date.parse("2026-12-01T12:00:00.000Z");

function makeProvider(input: {
  instanceId: string;
  driver?: string;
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
  modelIds?: ReadonlyArray<string>;
}): ServerProviderUsageWindow {
  return {
    id: input.id,
    kind: input.kind,
    label: input.id,
    usedPercent: input.usedPercent,
    ...(input.resetsAt === undefined ? {} : { resetsAt: IsoDateTime.make(input.resetsAt) }),
    ...(input.modelIds === undefined ? {} : { modelIds: input.modelIds }),
  };
}

describe("AccountPool", () => {
  it.each(["quota_aware", "priority"] as const)(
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
      expect(selectPooledCodexTurnInstance(input)).toBe(backup.instanceId);
      expect(
        selectPooledCodexTurnInstance({ ...input, providers: [codex("codex", 40, true), backup] }),
      ).toBe(main.instanceId);
      expect(selectPooledCodexTurnInstance({ ...input, providers: [main, exhausted] })).toBe(
        main.instanceId,
      );
      expect(
        selectPooledCodexTurnInstance({
          ...input,
          providers: [main, exhausted],
          requestedInstanceId: exhausted.instanceId,
        }),
      ).toBe(main.instanceId);
      expect(
        selectPooledCodexTurnInstance({
          ...input,
          providers: [main, exhausted],
          requestedInstanceId: exhausted.instanceId,
          cooldowns: new Map([[main.instanceId, NOW_MS + 1000]]),
        }),
      ).toBe(exhausted.instanceId);
    },
  );

  it("picks the same-driver instance with the lowest bottleneck utilization in quota_aware mode", () => {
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
      strategy: "quota_aware",
      nowMs: NOW_MS,
    });

    // claude-team1 bottleneck is 30%, claude-team2 bottleneck is 60%, claudeAgent is 80%.
    expect(selected).toBe("claude-team1");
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
      strategy: "quota_aware",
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
      strategy: "quota_aware",
      nowMs: NOW_MS,
    });

    expect(selected).toBe("claudeAgent");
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
        strategy: "quota_aware",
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
        strategy: "quota_aware",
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
      strategy: "quota_aware",
      nowMs: NOW_MS,
      switchMargin: 0,
      inFlightByInstance: new Map([
        [ProviderInstanceId.make("claudeAgent"), 2],
        [ProviderInstanceId.make("claude-team1"), 1],
      ]),
    });

    expect(selected).toBe("claude-team2");
  });

  it("keeps Priority on the requested account however many runs it carries", () => {
    const providers = ["claudeAgent", "claude-team1"].map((instanceId) =>
      makeProvider({ instanceId }),
    );

    const selected = selectBestPooledInstance({
      providers,
      requestedInstanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-5-5",
      strategy: "priority",
      nowMs: NOW_MS,
      inFlightByInstance: new Map([[ProviderInstanceId.make("claudeAgent"), 5]]),
    });

    expect(selected).toBe("claudeAgent");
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
        strategy: "quota_aware",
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
        strategy: "quota_aware",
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
      strategy: "quota_aware",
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
      strategy: "quota_aware",
      nowMs: NOW_MS,
      excludeInstanceIds: [ProviderInstanceId.make("codex")],
    });

    expect(selected).toBeNull();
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
      strategy: "quota_aware",
      nowMs: NOW_MS,
    });

    expect(selected).toBe("codex");
  });

  it("supports priority strategy by preferring requested if healthy, else first healthy in order", () => {
    const providers = [
      makeProvider({
        instanceId: "claudeAgent",
        windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: 100 })],
      }),
      makeProvider({
        instanceId: "claude-team1",
        windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: 70 })],
      }),
      makeProvider({
        instanceId: "claude-team2",
        windows: [makeWindow({ id: "five_hour", kind: "session", usedPercent: 5 })],
      }),
    ];

    const selected = selectBestPooledInstance({
      providers,
      requestedInstanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-5-5",
      strategy: "priority",
      nowMs: NOW_MS,
    });

    expect(selected).toBe("claude-team1");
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
      strategy: "quota_aware",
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
