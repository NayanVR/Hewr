import { type Model, PROVIDERS } from "@hewr/contracts";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useApp } from "./store.ts";

/** Who does the work: the models of every AI tool that is ready, under its name. `unset` says what choosing none means. */
export function ModelSelect({
  value,
  unset,
  onChange,
  explain = false,
  side,
  ...trigger
}: {
  value: Model | null;
  unset: string;
  onChange: (model: Model | null) => void;
  /** Also say what each is good at. */
  explain?: boolean;
  side?: "top";
} & Pick<React.ComponentProps<typeof SelectTrigger>, "id" | "className" | "aria-label" | "disabled">) {
  const providers = useApp((s) => s.setup?.providers) ?? [];
  const groups = providers.filter(({ state }) => state === "ready").map(({ id, models }) => ({ id, models }));
  // What was chosen stays on screen, also when it is no longer offered or its tool is signed out.
  const known = providers.flatMap(({ models }) => models).find(({ id }) => id === value);
  const listed = groups.some(({ models }) => models.some(({ id }) => id === value));
  const chosen = value && !listed ? [{ id: value, label: known?.label ?? value.slice(value.indexOf(":") + 1), about: "Not available right now." }] : [];
  const items = [{ value: null, label: unset }, ...[...chosen, ...groups.flatMap(({ models }) => models)].map(({ id, label }) => ({ value: id, label }))];
  const option = ({ id, label, about }: (typeof chosen)[number]) => (
    <SelectItem key={id} value={id}>
      <span className="whitespace-normal">
        {label}
        {explain && about && <span className="block text-muted-foreground">{about}</span>}
      </span>
    </SelectItem>
  );
  return (
    <Select items={items} value={value} disabled={trigger.disabled ?? false} onValueChange={onChange}>
      <SelectTrigger {...trigger}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent alignItemWithTrigger={false} {...(side ? { side, align: "start" } : {})}>
        <SelectGroup>
          <SelectItem value={null}>{unset}</SelectItem>
          {chosen.map(option)}
        </SelectGroup>
        {groups.map(({ id, models }) => (
          <SelectGroup key={id}>
            <SelectLabel>{PROVIDERS[id].name}</SelectLabel>
            {models.map(option)}
          </SelectGroup>
        ))}
      </SelectContent>
    </Select>
  );
}
