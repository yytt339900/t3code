import { useGT } from "gt-react";
import { LightbulbIcon } from "lucide-react";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";

export function PromptSuggestionButton({
  requesting,
  disabled,
  onRequest,
}: {
  readonly requesting: boolean;
  readonly disabled: boolean;
  readonly onRequest: () => void;
}) {
  const gt = useGT();
  const label = requesting ? gt`Suggesting the next prompt…` : gt`Suggest the next prompt`;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={disabled || requesting}
          aria-label={label}
          aria-busy={requesting}
          onPointerDown={(event) => event.preventDefault()}
          onClick={onRequest}
        />
      }
      label={label}
    >
      {requesting ? <Spinner size="sm" aria-hidden="true" /> : <LightbulbIcon />}
    </SharedTooltipTrigger>
  );
}
