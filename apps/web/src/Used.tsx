import type { Used as UsedView } from "@hewr/contracts";
import { cn } from "cn";
import { type ReactNode, useState } from "react";
import { Section } from "@/components/page.tsx";
import { Button } from "@/components/ui/button";
import { ago } from "./Home.tsx";
import { isRunning, useApp } from "./store.ts";

/** Hands what went wrong to the AI, in the open chat. */
export type Fix = (context: string) => void;
const many = (n: number, one: string, more = `${one}s`) => `${n.toLocaleString("en")} ${n === 1 ? one : more}`;
export const people = (n: number) => (n ? many(n, "person", "people") : "Nobody");
const dayOf = (day: string) => new Date(`${day}T12:00`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
const COUNTRY = new Intl.DisplayNames("en", { type: "region", fallback: "code" });
const country = (code: string) => (/^[A-Z]{2}$/.test(code) ? COUNTRY.of(code)! : "Somewhere else");

/** Who uses the app online and what they do in it. Counted by the Keeper, in the person's own account; nobody can be recognised in it. */
export function Used({ used }: { used: UsedView | null | undefined }) {
  if (!used) return <p className="text-muted-foreground">{used === null ? "Couldn’t be looked up right now." : "Looking…"}</p>;
  const { days, did, from, on, places } = used;
  if (!days.some(({ people }) => people)) return <p className="text-muted-foreground">Nobody has opened it yet. Share the link, and visitors show up here within a minute.</p>;
  const all = on.reduce((sum, { n }) => sum + n, 0);
  const phones = Math.round(((on.find(({ name }) => name === "phone")?.n ?? 0) / Math.max(all, 1)) * 100);
  return (
    <>
      <Chart days={days} />
      <Section title="What they did">
        {did.length ? <Counted list={did} /> : <p className="text-muted-foreground">Ask in the chat to count things like orders or bookings.</p>}
      </Section>
      <div className="grid gap-6 min-[560px]:grid-cols-2">
        <Section title="Where they are">
          <Counted list={places.map(({ name, n }) => ({ name: country(name), n }))}>
            {all > 0 && <p className="mt-1 text-muted-foreground">{phones}% on a phone</p>}
          </Counted>
        </Section>
        <Section title="How they found it">{from.length ? <Counted list={from} /> : <p className="text-muted-foreground">They opened the link directly.</p>}</Section>
      </div>
      <p className="text-xs text-muted-foreground">Last 30 days, your own visits included. No names, no cookies.</p>
    </>
  );
}

function Chart({ days }: { days: UsedView["days"] }) {
  const [shown, setShown] = useState<number | null>(null);
  const last = days.length - 1;
  const day = days[shown ?? last]!;
  const most = Math.max(...days.map(({ people }) => people));
  return (
    <div>
      <p aria-live="polite">
        <span className="text-2xl font-semibold tracking-tight">{people(day.people)}</span>{" "}
        <span className="text-muted-foreground">
          {shown === null || shown === last ? "today" : dayOf(day.day)}
          {day.visits > 0 && ` · opened ${many(day.visits, "time")}`}
        </span>
      </p>
      <div className="mt-4 flex h-28 items-stretch border-b" onPointerLeave={() => setShown(null)}>
        {days.map(({ day, people: n, visits }, index) => (
          <button
            key={day}
            type="button"
            aria-label={`${dayOf(day)}: ${people(n)}, opened ${many(visits, "time")}`}
            className="flex min-w-0 flex-1 items-end justify-center px-px focus-visible:outline-none"
            onPointerEnter={() => setShown(index)}
            onFocus={() => setShown(index)}
            onBlur={() => setShown(null)}
          >
            <span className={cn("w-full max-w-6 rounded-t bg-app transition-opacity", shown !== null && shown !== index && "opacity-40")} style={{ height: n ? `max(3px, ${(n / most) * 100}%)` : 0 }} />
          </button>
        ))}
      </div>
      <p className="mt-1 flex justify-between text-xs text-muted-foreground">
        <span>{dayOf(days[0]!.day)}</span>
        <span>Most in a day: {most.toLocaleString("en")}</span>
        <span>Today</span>
      </p>
    </div>
  );
}

const Counted = ({ list, children }: { list: UsedView["did"]; children?: ReactNode }) => (
  <>
    <ul className="space-y-1">
      {list.map(({ name, n }) => (
        <li key={name} className="flex justify-between gap-4">
          <span className="min-w-0 break-words">{name}</span>
          <span>{n.toLocaleString("en")}</span>
        </li>
      ))}
    </ul>
    {children}
  </>
);

/** Errors people ran into, and the one thing to do about them. */
export function Wrong({ wrong, onFix }: { wrong: UsedView["wrong"]; onFix: Fix }) {
  const running = useApp(isRunning);
  const raw = wrong.map(({ what, said, n }) => `${what}: ${said} (${n}×)`).join("\n");
  return (
    <div className="flex items-start gap-3 rounded-xl border px-3.5 py-3">
      <div className="min-w-0 flex-1">
        <h3 className="font-medium text-destructive">Something went wrong {many(wrong.reduce((sum, { n }) => sum + n, 0), "time")}</h3>
        <details className="text-muted-foreground">
          <summary>Last {ago(wrong[0]!.at)}</summary>
          <pre className="selectable mt-1 max-h-40 overflow-auto text-xs whitespace-pre-wrap">{raw}</pre>
        </details>
      </div>
      <Button variant="outline" size="sm" disabled={running} onClick={() => onFix(raw)}>
        Have it fixed
      </Button>
    </div>
  );
}
