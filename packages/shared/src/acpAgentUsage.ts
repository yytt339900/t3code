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

const ICON_REGISTRY_AGENT_IDS: Readonly<Record<AcpAgentUsageProvider, string>> = {
  zcode: "glm-acp-agent",
  qwen: "qwen-code",
};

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

/** Official ACP Registry agent id whose icon matches a recognized local/fork ACP agent config. */
export function acpAgentFallbackRegistryAgentId(config: unknown): string | null {
  const provider = acpAgentUsageProvider(config);
  return provider === null ? null : ICON_REGISTRY_AGENT_IDS[provider];
}
