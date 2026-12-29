import { TextGenerationError } from "@t3tools/contracts/git";
import type {
  TranslatePlainLanguageInput,
  TranslatePlainLanguageResult,
} from "@t3tools/contracts/server";
import { resolvePlainLanguageTranslationModelSelection } from "@t3tools/shared/serverSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "./TextGeneration.ts";

const PLAIN_LANGUAGE_DEFAULT_TARGET_LANGUAGE = "中文（简体）";
const PLAIN_LANGUAGE_MAX_CHUNK_CHARS = 8_000;
const PLAIN_LANGUAGE_MIN_CHUNK_CHARS = 500;
const isTextGenerationError = Schema.is(TextGenerationError);

/** Splits long responses on paragraph boundaries while keeping oversized blocks bounded. */
export function chunkPlainLanguageText(
  text: string,
  maxChars = PLAIN_LANGUAGE_MAX_CHUNK_CHARS,
): ReadonlyArray<string> {
  const cap = Math.max(PLAIN_LANGUAGE_MIN_CHUNK_CHARS, Math.round(maxChars));
  const trimmed = text.trim();
  if (trimmed.length <= cap) return [trimmed];
  const chunks: string[] = [];
  let current = "";
  for (const para of trimmed.split(/\n{2,}/)) {
    const piece = para.trim();
    if (piece.length === 0) continue;
    if (piece.length > cap) {
      if (current.length > 0) {
        chunks.push(current);
        current = "";
      }
      for (let i = 0; i < piece.length; i += cap) {
        chunks.push(piece.slice(i, i + cap));
      }
      continue;
    }
    const next = current.length === 0 ? piece : `${current}\n\n${piece}`;
    if (next.length > cap) {
      chunks.push(current);
      current = piece;
    } else {
      current = next;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks.length === 0 ? [trimmed] : chunks;
}

/**
 * Built-in plain-language rewrite prompt inspired by dsh-agy-link:
 * spoken register, short sentences, zero report formatting, full factual fidelity.
 */
export function buildPlainLanguageTranslationPrompt(
  text: string,
  targetLanguage = PLAIN_LANGUAGE_DEFAULT_TARGET_LANGUAGE,
  maxChars = PLAIN_LANGUAGE_MAX_CHUNK_CHARS,
): string {
  const lang = targetLanguage.trim() || PLAIN_LANGUAGE_DEFAULT_TARGET_LANGUAGE;
  const limit = Math.max(PLAIN_LANGUAGE_MIN_CHUNK_CHARS, Math.round(maxChars));
  const isLong = text.length > Math.min(2_000, Math.floor(limit / 4));
  const lines = [
    `把下面这段 AI 回复的原文，用${lang}讲成大白话，就像当面给同事解释：`,
    "说人话、用短句，怎么顺口怎么来；别用行话、缩写和「首先 / 其次 / 综上 / 因此 / 旨在 / 该方案」这类书面词，遇到术语先用日常说法讲清它大概是干什么的。",
    "原文说了多少就讲多少，该长就长、该短就短，别压成几句结论，也别写成标题或分点报告。",
    "别改原意，别加原文没有的内容，别替它下结论，也不要漏掉关键条件、前提或风险。",
    ...(isLong ? ["原文比较长，按它自己的顺序一步步讲完，别漏掉关键细节。"] : []),
    "只输出讲解本身，不要前言、不要复述我发的内容、不要反问我。",
    "",
    "<content>",
    text,
    "</content>",
  ];
  return lines.join("\n");
}

export class PlainLanguageTranslation extends Context.Service<
  PlainLanguageTranslation,
  {
    readonly translate: (
      input: TranslatePlainLanguageInput,
    ) => Effect.Effect<TranslatePlainLanguageResult, TextGenerationError>;
  }
>()("t3/textGeneration/PlainLanguageTranslation") {}

const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;

  return PlainLanguageTranslation.of({
    translate: Effect.fn("PlainLanguageTranslation.translate")(
      function* (input) {
        const source = input.text.trim();
        if (source.length === 0) {
          return yield* new TextGenerationError({
            operation: "generatePlainLanguageTranslation",
            detail: "Cannot translate an empty message.",
          });
        }
        const settings = yield* settingsService.getSettings;
        const providers = yield* providerRegistry.getProviders;
        const modelSelection = resolvePlainLanguageTranslationModelSelection(settings, providers);
        const targetLanguage =
          input.targetLanguage?.trim() || PLAIN_LANGUAGE_DEFAULT_TARGET_LANGUAGE;
        // Run inside an isolated empty temp dir so providers cannot inspect or touch any checkout.
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-plain-translate-" });
        const chunks = chunkPlainLanguageText(source);
        const parts: string[] = [];
        for (const chunk of chunks) {
          const generated = yield* textGeneration.generatePlainLanguageTranslation({
            cwd,
            prompt: buildPlainLanguageTranslationPrompt(chunk, targetLanguage),
            modelSelection,
          });
          const translated = generated.translation.trim();
          if (translated.length === 0) {
            return yield* new TextGenerationError({
              operation: "generatePlainLanguageTranslation",
              detail: "The model returned an empty translation.",
            });
          }
          parts.push(translated);
        }
        return {
          text: parts.join("\n\n"),
          modelSelection,
        };
      },
      Effect.scoped,
      Effect.mapError((cause) =>
        isTextGenerationError(cause)
          ? cause
          : new TextGenerationError({
              operation: "generatePlainLanguageTranslation",
              detail: "Plain-language translation failed.",
              cause,
            }),
      ),
    ),
  });
});

export const layer = Layer.effect(PlainLanguageTranslation, make);
