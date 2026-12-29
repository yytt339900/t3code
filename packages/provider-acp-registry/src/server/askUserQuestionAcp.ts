import type { OrchestrationV2UserInputQuestion } from "@t3tools/contracts/orchestrationV2";
import type { AcpAdapterFlavor } from "@t3tools/provider-acp/server/adapter";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

const SKIP_OPTION_ID = "__skip__";

const isAskedQuestion = Schema.is(
  Schema.Struct({
    question: Schema.String,
    header: Schema.optional(Schema.String),
    options: Schema.optional(
      Schema.Array(
        Schema.Struct({ label: Schema.String, description: Schema.optional(Schema.String) }),
      ),
    ),
  }),
);

function isAskUserQuestionRequest(
  request: Parameters<NonNullable<AcpAdapterFlavor["extractPermissionQuestion"]>>[0],
): boolean {
  const { toolCall } = request;
  if (toolCall.name === "AskUserQuestion") return true;
  const claudeCode = Predicate.isObject(toolCall._meta) ? toolCall._meta.claudeCode : undefined;
  return Predicate.isObject(claudeCode) && claudeCode.toolName === "AskUserQuestion";
}

// ZCode's ACP bridge (and Claude-style AskUserQuestion fallbacks) put one question in each
// session/request_permission: the question is the title, every choice is an option id the
// agent reads back, and a skip option or a dismissed prompt declines the whole ask. The
// bridge splits a multi-select question into one Include/Skip pair per option.
export const extractAskUserQuestionPermission: NonNullable<
  AcpAdapterFlavor["extractPermissionQuestion"]
> = (request) => {
  if (!isAskUserQuestionRequest(request)) return undefined;
  const { toolCall } = request;
  const choices = request.options.filter(
    (option) =>
      option.optionId !== SKIP_OPTION_ID &&
      (option.kind === "allow_once" || option.kind === "reject_once") &&
      option.name.trim().length > 0,
  );
  const rawInput = toolCall.rawInput;
  const raw: ReadonlyArray<unknown> =
    Predicate.isObject(rawInput) && Array.isArray(rawInput.questions) ? rawInput.questions : [];
  const asked = raw.filter(isAskedQuestion);
  const title = toolCall.title?.trim() || undefined;
  const source =
    asked.find(
      (entry) =>
        title !== undefined &&
        (title === entry.question || title.startsWith(`${entry.question}\n`)),
    ) ?? (asked.length === 1 ? asked[0] : undefined);
  const text = title ?? source?.question.trim();
  if (text === undefined || text.length === 0 || choices.length === 0) return undefined;

  const described = new Map(
    (source?.options ?? []).map((option) => [option.label, option.description?.trim()] as const),
  );
  const options = choices.map((option) => {
    const label = option.name.trim();
    const description = described.get(option.optionId.replace(/:yes$/, ""))?.trim();
    return { label, description: description || label };
  });
  const question: OrchestrationV2UserInputQuestion = {
    id: "0",
    header: source?.header?.trim() || "Question",
    question: text,
    options,
    multiSelect: false,
    // The agent can only take one of the offered option ids; leaving the question unanswered declines it.
    allowCustomAnswer: false,
    required: false,
  };
  return {
    questions: [question],
    respond: (answers) => {
      const answer = answers[question.id];
      const picked = Array.isArray(answer) ? answer[0] : answer;
      const choice = choices.find((option) => option.name.trim() === picked);
      return choice === undefined
        ? undefined
        : { outcome: { outcome: "selected", optionId: choice.optionId } };
    },
  };
};
