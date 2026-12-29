import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PlainLanguageTranslation from "./PlainLanguageTranslation.ts";
import * as TextGeneration from "./TextGeneration.ts";

describe("PlainLanguageTranslation", () => {
  it("splits long text on paragraph boundaries and hard-splits oversized blocks", () => {
    const paraA = "a".repeat(300);
    const paraB = "b".repeat(300);
    const chunks = PlainLanguageTranslation.chunkPlainLanguageText(`${paraA}\n\n${paraB}`, 500);
    expect(chunks).toEqual([paraA, paraB]);

    const huge = "x".repeat(1_200);
    const hardChunks = PlainLanguageTranslation.chunkPlainLanguageText(huge, 500);
    expect(hardChunks).toEqual(["x".repeat(500), "x".repeat(500), "x".repeat(200)]);
  });

  it("builds a spoken-register plain-language prompt wrapping source content", () => {
    const prompt = PlainLanguageTranslation.buildPlainLanguageTranslationPrompt("测试原文");
    expect(prompt).toContain("大白话");
    expect(prompt).toContain("<content>\n测试原文\n</content>");
  });

  it.effect("uses the dedicated translation model selection and joins translated chunks", () =>
    Effect.gen(function* () {
      const qwenId = ProviderInstanceId.make("acpRegistry_qwen_code");
      const dedicatedSelection: ModelSelection = {
        instanceId: qwenId,
        model: "deepseek-v4.1-flash",
      };
      const calls: Array<{ readonly prompt: string; readonly modelSelection: ModelSelection }> = [];

      const textGenLayer = Layer.succeed(
        TextGeneration.TextGeneration,
        TextGeneration.TextGeneration.of({
          generateCommitMessage: () => Effect.die("unused"),
          generatePrContent: () => Effect.die("unused"),
          generateBranchName: () => Effect.die("unused"),
          generateThreadTitle: () => Effect.die("unused"),
          generateReviewGuide: () => Effect.die("unused"),
          generateTranscriptionPostProcessing: () => Effect.die("unused"),
          generatePlainLanguageTranslation: (input) =>
            Effect.sync(() => {
              calls.push({ prompt: input.prompt, modelSelection: input.modelSelection });
              return { translation: `大白话第${calls.length}段` };
            }),
          generatePromptSuggestion: () => Effect.die("unused"),
        }),
      );

      const providerRegistryLayer = Layer.succeed(
        ProviderRegistry.ProviderRegistry,
        ProviderRegistry.ProviderRegistry.of({
          getProviders: Effect.succeed([
            {
              instanceId: qwenId,
              driver: ProviderDriverKind.make("acpRegistry"),
              enabled: true,
              installed: true,
              status: "ready",
              auth: { status: "authenticated" },
              version: null,
              checkedAt: "1970-01-01T00:00:00Z",
              models: [],
              slashCommands: [],
              skills: [],
            },
          ]),
          refresh: () => Effect.succeed([]),
          refreshInstance: () => Effect.succeed([]),
          reloadSecretsAndRefresh: () => Effect.succeed([]),
          rebuildMissingAndRefresh: Effect.succeed([]),
          applySecretAndRefresh: () => Effect.succeed([]),
          prepareUpdate: () => Effect.void,
          refreshAfterUpdate: () => Effect.succeed([]),
          refreshWorkspaceSnapshot: () => Effect.succeed([]),
          runtimeModeLimits: () => Effect.succeed([]),
          invalidateModelCaches: () => Effect.void,
          refreshModelCatalog: Effect.void,
          refreshUsageLimits: () => Effect.void,
          getProviderMaintenanceCapabilitiesForInstance: () => Effect.die("unused"),
          setProviderMaintenanceActionState: () => Effect.succeed([]),
          preloadAdapter: () => Effect.void,
          rescanWorkspace: () => Effect.succeed([]),
          streamChanges: Stream.empty,
        }),
      );

      const service = yield* PlainLanguageTranslation.PlainLanguageTranslation.pipe(
        Effect.provide(
          PlainLanguageTranslation.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                ServerSettings.layerTest({
                  providerInstances: {
                    [qwenId]: {
                      driver: ProviderDriverKind.make("acpRegistry"),
                      enabled: true,
                    },
                  },
                  plainLanguageTranslationModelSelection: dedicatedSelection,
                }),
                providerRegistryLayer,
                textGenLayer,
                NodeServices.layer,
              ),
            ),
          ),
        ),
      );

      const longSource = `${"第一段内容".repeat(1_200)}\n\n${"第二段内容".repeat(1_200)}`;
      const result = yield* service.translate({ text: longSource });
      expect(result).toEqual({
        text: "大白话第1段\n\n大白话第2段",
        modelSelection: dedicatedSelection,
      });
      expect(calls).toHaveLength(2);
      expect(calls[0]?.modelSelection).toEqual(dedicatedSelection);
    }),
  );
});
