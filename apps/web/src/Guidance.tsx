import type { Settings } from "@hewr/contracts";
import { useId } from "react";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";

/** How Claude should work, for every app or for one. Saved as people go; there is no button to forget. */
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
  const models = [
    { value: null, label: unset },
    { value: "opus", label: "Opus: the most capable, uses up your plan fastest" },
    { value: "sonnet", label: "Sonnet: capable, and lighter on your plan" },
    { value: "haiku", label: "Haiku: the quickest and lightest, for small changes" },
  ] as const;
  return (
    <FieldGroup>
      <Field>
        <FieldLabel htmlFor={`${id}-know`}>What Claude should always know</FieldLabel>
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
        <FieldLabel htmlFor={`${id}-model`}>Which Claude does the work</FieldLabel>
        <Select items={models} value={value.model} onValueChange={(model) => onChange({ model })}>
          <SelectTrigger id={`${id}-model`} className="w-full data-placeholder:text-foreground">
            <SelectValue />
          </SelectTrigger>
          <SelectContent alignItemWithTrigger={false}>
            {models.map((model) => (
              <SelectItem key={model.label} value={model.value}>
                {model.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
    </FieldGroup>
  );
}
