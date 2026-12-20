import type { AcpAdapterV2Flavor } from "@t3tools/provider-acp/server/adapter";
import * as Predicate from "effect/Predicate";

// ZCode's bridge sends ExitPlanMode as a plain approve/reject permission request and carries the
// plan only in `content` and `rawInput`; without it the approval card would say only "Exit plan mode".
export const exitPlanModeApprovalPresentation: NonNullable<
  AcpAdapterV2Flavor["approvalPresentation"]
> = (request) => {
  const { toolCall } = request;
  if (toolCall.name !== "ExitPlanMode") return undefined;
  const fromContent = (toolCall.content ?? []).flatMap((entry) =>
    entry.type === "content" && entry.content.type === "text" ? [entry.content.text] : [],
  );
  const rawPlan = Predicate.isObject(toolCall.rawInput) ? toolCall.rawInput.plan : undefined;
  const plan = (fromContent.length > 0 ? fromContent.join("\n") : rawPlan)?.toString().trim();
  return plan === undefined || plan.length === 0 ? undefined : { prompt: plan };
};
