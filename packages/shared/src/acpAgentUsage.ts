// Fork exception to docs/internals/03_providers.md: T3 reads these ACP agents' local usage records.

export type AcpAgentUsageProvider = "zcode" | "qwen";

const LOCAL_COMMANDS: ReadonlyArray<readonly [AcpAgentUsageProvider, RegExp]> = [
  ["zcode", /^zcode(?:-acp(?:-server|-bridge)?)?(?:\.(?:exe|cmd|bat))?$/i],
  ["qwen", /^qwen(?:-code)?(?:\.(?:exe|cmd|bat))?$/i],
];

const REGISTRY_AGENTS: ReadonlyMap<string, AcpAgentUsageProvider> = new Map([
  ["zcode-acp", "zcode"],
  ["qwen-code", "qwen"],
]);

/** Whose usage records an `acpRegistry` instance's saved config points at, or null for any other agent. */
export function acpAgentUsageProvider(config: unknown): AcpAgentUsageProvider | null {
  if (typeof config !== "object" || config === null) return null;
  const { source, agentId, commandPath } = config as Record<string, unknown>;
  if (source !== "local") {
    return typeof agentId === "string" ? (REGISTRY_AGENTS.get(agentId.trim()) ?? null) : null;
  }
  const command = typeof commandPath === "string" ? commandPath.trim().split(/[\\/]/).pop()! : "";
  return LOCAL_COMMANDS.find(([, pattern]) => pattern.test(command))?.[0] ?? null;
}
