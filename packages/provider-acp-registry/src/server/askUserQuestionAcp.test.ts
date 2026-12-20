import type { AcpAdapterV2Flavor } from "@t3tools/provider-acp/server/adapter";
import { describe, expect, it } from "vite-plus/test";

import { extractAskUserQuestionPermission } from "./askUserQuestionAcp.ts";
import { exitPlanModeApprovalPresentation } from "./exitPlanModeAcp.ts";

type PermissionRequest = Parameters<
  NonNullable<AcpAdapterV2Flavor["extractPermissionQuestion"]>
>[0];

const askedQuestions = [
  {
    question: "Which approach?",
    header: "Approach",
    multiSelect: false,
    options: [
      { label: "Probe", description: "Send one request" },
      { label: "Revert", description: "Use the old model" },
    ],
  },
  {
    question: "Which checks?",
    header: "Checks",
    multiSelect: true,
    options: [
      { label: "Lint", description: "Run lint" },
      { label: "Tests", description: "Run tests" },
    ],
  },
];

// The shapes zcode-acp-server sends: one permission request per single-select question, and one
// Include/Skip pair per option of a multi-select question.
const singleSelect = (): PermissionRequest => ({
  sessionId: "session-id",
  toolCall: {
    toolCallId: "ask-1_0",
    name: "AskUserQuestion",
    title: "Which approach?",
    rawInput: { questions: askedQuestions },
  },
  options: [
    { optionId: "Probe", kind: "allow_once", name: "Probe" },
    { optionId: "Revert", kind: "allow_once", name: "Revert" },
    { optionId: "__skip__", kind: "reject_once", name: "Skip" },
  ],
});

const multiSelect = (): PermissionRequest => ({
  sessionId: "session-id",
  toolCall: {
    toolCallId: "ask-1_1_0",
    name: "AskUserQuestion",
    title: 'Which checks?\n— include "Lint"?',
    rawInput: { questions: askedQuestions },
  },
  options: [
    { optionId: "Lint:yes", kind: "allow_once", name: "Include: Lint" },
    { optionId: "Lint:no", kind: "reject_once", name: "Skip: Lint" },
  ],
});

describe("extractAskUserQuestionPermission", () => {
  it("offers each single-select option and sends back the one the user picked", () => {
    const extracted = extractAskUserQuestionPermission(singleSelect());
    expect(extracted?.questions).toEqual([
      {
        id: "0",
        header: "Approach",
        question: "Which approach?",
        options: [
          { label: "Probe", description: "Send one request" },
          { label: "Revert", description: "Use the old model" },
        ],
        multiSelect: false,
        allowCustomAnswer: false,
        required: false,
      },
    ]);
    expect(extracted?.respond({ "0": "Revert" })).toEqual({
      outcome: { outcome: "selected", optionId: "Revert" },
    });
    expect(extracted?.respond({ "0": ["Probe"] })).toEqual({
      outcome: { outcome: "selected", optionId: "Probe" },
    });
  });

  it("declines when the user answers nothing or something it did not offer", () => {
    const extracted = extractAskUserQuestionPermission(singleSelect());
    expect(extracted?.respond({})).toBeUndefined();
    expect(extracted?.respond({ "0": "Skip" })).toBeUndefined();
    expect(extracted?.respond({ "0": "Something else" })).toBeUndefined();
  });

  it("offers both halves of a multi-select Include/Skip pair", () => {
    const extracted = extractAskUserQuestionPermission(multiSelect());
    expect(extracted?.questions[0]).toMatchObject({
      header: "Checks",
      question: 'Which checks?\n— include "Lint"?',
      options: [
        { label: "Include: Lint", description: "Run lint" },
        { label: "Skip: Lint", description: "Skip: Lint" },
      ],
    });
    expect(extracted?.respond({ "0": "Include: Lint" })).toEqual({
      outcome: { outcome: "selected", optionId: "Lint:yes" },
    });
    expect(extracted?.respond({ "0": "Skip: Lint" })).toEqual({
      outcome: { outcome: "selected", optionId: "Lint:no" },
    });
  });

  it("recognizes Claude-style tool metadata and falls back without rawInput", () => {
    const request = singleSelect();
    const extracted = extractAskUserQuestionPermission({
      ...request,
      toolCall: {
        toolCallId: "ask-2",
        title: "Pick one",
        _meta: { claudeCode: { toolName: "AskUserQuestion" } },
      },
    });
    expect(extracted?.questions[0]).toMatchObject({
      header: "Question",
      question: "Pick one",
      options: [
        { label: "Probe", description: "Probe" },
        { label: "Revert", description: "Revert" },
      ],
    });
  });

  it("ignores other permission requests and requests with nothing to choose", () => {
    const request = singleSelect();
    expect(
      extractAskUserQuestionPermission({
        ...request,
        toolCall: { toolCallId: "bash-1", name: "Bash", title: "Tool permission (Bash)" },
      }),
    ).toBeUndefined();
    expect(
      extractAskUserQuestionPermission({
        ...request,
        options: [{ optionId: "__skip__", kind: "reject_once", name: "Skip" }],
      }),
    ).toBeUndefined();
  });
});

describe("exitPlanModeApprovalPresentation", () => {
  const planRequest = (toolCall: Record<string, unknown>): PermissionRequest =>
    ({
      sessionId: "session-id",
      toolCall: { toolCallId: "plan-1", name: "ExitPlanMode", ...toolCall },
      options: [{ optionId: "approve", kind: "allow_once", name: "Approve" }],
    }) as PermissionRequest;
  const parsed = {} as Parameters<typeof exitPlanModeApprovalPresentation>[1];

  it("shows the plan text on the approval card", () => {
    expect(
      exitPlanModeApprovalPresentation(
        planRequest({
          title: "Exit plan mode",
          content: [{ type: "content", content: { type: "text", text: "1. Edit the file" } }],
        }),
        parsed,
      ),
    ).toEqual({ prompt: "1. Edit the file" });
    expect(
      exitPlanModeApprovalPresentation(planRequest({ rawInput: { plan: "2. Run tests" } }), parsed),
    ).toEqual({ prompt: "2. Run tests" });
  });

  it("leaves other requests and plan-less requests alone", () => {
    expect(exitPlanModeApprovalPresentation(planRequest({}), parsed)).toBeUndefined();
    expect(
      exitPlanModeApprovalPresentation(
        planRequest({ name: "Bash", rawInput: { plan: "not a plan" } }),
        parsed,
      ),
    ).toBeUndefined();
  });
});
