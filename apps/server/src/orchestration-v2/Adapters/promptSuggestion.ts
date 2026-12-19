import type { ProviderAdapterV2TurnInput } from "@t3tools/provider-core/server/ProviderAdapter";

// Accepting a suggestion inserts only text, so repeating this prompt drops its attachments.
export function repeatsAttachmentPrompt(
  turn: {
    readonly message: Pick<ProviderAdapterV2TurnInput["message"], "attachments" | "text">;
    readonly inlineContextLength?: number | undefined;
  },
  suggestion: string,
): boolean {
  return (
    turn.message.attachments.length > 0 &&
    turn.message.text.slice(turn.inlineContextLength).trim().toLowerCase() ===
      suggestion.toLowerCase()
  );
}
