import type { Settings } from "@hewr/contracts";
import { useId } from "react";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Textarea } from "@/components/ui/textarea";
import { ModelSelect } from "./ModelSelect.tsx";

/** How the AI should work, for every app or for one. Saved as people go; there is no button to forget. */
export function Guidance({
  value,
  unset,
  placeholder,
  onChange,
}: {
  value: Settings;
  /** What it means to not choose a model here. */
  unset: string;
  placeholder: string;
  onChange: (patch: Partial<Settings>) => void;
}) {
  const id = useId();
  return (
    <FieldGroup>
      <Field>
        <FieldLabel htmlFor={`${id}-know`}>What it should always know</FieldLabel>
        <Textarea
          id={`${id}-know`}
          defaultValue={value.instructions}
          placeholder={placeholder}
          maxLength={4_000}
          className="selectable max-h-60 min-h-20 resize-none leading-relaxed"
          onBlur={(e) => {
            const instructions = e.target.value.trim();
            if (instructions !== value.instructions) onChange({ instructions });
          }}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor={`${id}-model`}>Who does the work</FieldLabel>
        <ModelSelect id={`${id}-model`} className="w-full data-placeholder:text-foreground" explain unset={unset} value={value.model} onChange={(model) => onChange({ model })} />
      </Field>
    </FieldGroup>
  );
}
