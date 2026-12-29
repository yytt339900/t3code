import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { LanguagesIcon } from "lucide-react";
import { type MouseEvent } from "react";

import {
  togglePlainLanguageTranslation,
  usePlainLanguageTranslation,
} from "../../lib/plainLanguageTranslations";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";

export function PlainLanguageTranslateButton({
  translationKey,
  environmentId,
  text,
}: {
  readonly translationKey: string;
  readonly environmentId: EnvironmentId;
  readonly text: string;
}) {
  const gt = useGT();
  const state = usePlainLanguageTranslation(translationKey, text);
  const translating = state.status === "translating";
  const showingTranslation = state.view === "translated" && state.translatedText !== null;
  const hasTranslation = state.translatedText !== null;

  const label = translating
    ? gt`Translating to plain language…`
    : showingTranslation
      ? gt`Show original`
      : hasTranslation
        ? gt`Show plain-language translation`
        : gt`Translate to plain language`;

  const tooltip = showingTranslation
    ? state.model
      ? gt`Show original (${{ model: state.model }} · Shift+click to re-translate)`
      : gt`Show original (Shift+click to re-translate)`
    : label;

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    void togglePlainLanguageTranslation({
      key: translationKey,
      environmentId,
      sourceText: text,
      force: event.shiftKey,
    }).then((result) => {
      if (!result.ok) {
        toastManager.add({
          type: "error",
          title: gt`Could not translate message`,
          description: result.error,
        });
      }
    });
  };

  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="xs"
          variant={showingTranslation ? "ghost" : "ghost-muted"}
          disabled={translating}
          aria-label={label}
          aria-pressed={showingTranslation}
          onClick={handleClick}
        />
      }
      label={<p>{tooltip}</p>}
    >
      <LanguagesIcon
        className={cn(
          "size-3",
          translating && "motion-safe:animate-pulse",
          showingTranslation && "text-primary",
        )}
      />
    </SharedTooltipTrigger>
  );
}
