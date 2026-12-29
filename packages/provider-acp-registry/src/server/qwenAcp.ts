import type { OrchestrationV2UserInputQuestion } from "@t3tools/contracts/orchestrationV2";
import type { AcpAdapterFlavor } from "@t3tools/provider-acp/server/adapter";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

const isQwenQuestion = Schema.is(
  Schema.Struct({
    question: Schema.String,
    header: Schema.optional(Schema.String),
    options: Schema.Array(
      Schema.Struct({ label: Schema.String, description: Schema.optional(Schema.String) }),
    ),
    multiSelect: Schema.optional(Schema.Boolean),
  }),
);

// Qwen Code asks ask_user_question through session/request_permission with Submit/Cancel options
// and reads the replies from a top-level `answers` on the response, keyed by question index.
export const extractQwenPermissionQuestion: NonNullable<
  AcpAdapterFlavor["extractPermissionQuestion"]
> = (request) => {
  const meta = request.toolCall._meta;
  if (!Predicate.isObject(meta) || meta.qwenInteractionKind !== "user_question") return undefined;
  const submit = request.options.find((option) => option.kind === "allow_once");
  const rawInput = request.toolCall.rawInput;
  const raw: ReadonlyArray<unknown> = Array.isArray(meta.qwenQuestions)
    ? meta.qwenQuestions
    : Predicate.isObject(rawInput) && Array.isArray(rawInput.questions)
      ? rawInput.questions
      : [];
  const questions = raw.flatMap((entry, index): Array<OrchestrationV2UserInputQuestion> => {
    if (!isQwenQuestion(entry) || entry.question.trim().length === 0) return [];
    const options = entry.options.flatMap((option) => {
      const label = option.label.trim();
      return label.length === 0
        ? []
        : [{ label, description: option.description?.trim() || label }];
    });
    return [
      {
        id: String(index),
        header: entry.header?.trim() || `Question ${index + 1}`,
        question: entry.question.trim(),
        options,
        multiSelect: entry.multiSelect === true,
      },
    ];
  });
  if (submit === undefined || questions.length === 0) return undefined;
  return {
    questions,
    respond: (answers) => ({
      outcome: { outcome: "selected", optionId: submit.optionId },
      answers: Object.fromEntries(
        questions.flatMap(({ id }) => {
          const answer = answers[id];
          // Qwen's own dialog joins multi-select labels the same way.
          const text = Array.isArray(answer)
            ? answer.filter(Predicate.isString).join(", ")
            : Predicate.isString(answer)
              ? answer
              : "";
          return text.trim().length === 0 ? [] : [[id, text]];
        }),
      ),
    }),
  };
};
