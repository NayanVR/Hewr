import type { Part, PartsLogEntry, PartsPlan, PartsProblem, PartsView } from "@hewr/contracts";
import { cn } from "cn";
import { CircleAlert, CircleCheck, CircleDashed } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { api, attempt } from "./api.ts";
import { ago } from "./Home.tsx";
import { isRunning, useApp } from "./store.ts";

const STATE: Record<Part["state"], string> = {
  new: "Needed. Not added yet.",
  working: "In place",
  unfinished: "Interrupted before it was finished",
  missing: "Gone. It was deleted outside Hewr.",
  unused: "Your app no longer uses it. Kept, with everything in it.",
  leaving: "No longer needed",
  online: "Only the version that’s online still uses it. You can remove it after you update that.",
  unknown: "Couldn’t be checked",
};
const PENDING = new Set<Part["state"]>(["new", "unfinished", "missing", "leaving"]);
export const needsAttention = (view: PartsView | null) =>
  !!view && (view.problem !== null || view.parts.some((part) => PENDING.has(part.state)) || view.services.some((service) => service.online === "needed") || view.schedules.some(({ online, last }) => online === "on" && (last?.state === "failed" || last?.state === "cut")));

/** Cloudflare's own page for making a key, already filled in with only what Hewr needs. */
const KEY_PAGE = `https://dash.cloudflare.com/profile/api-tokens?${new URLSearchParams({
  permissionGroupKeys: JSON.stringify([
    { key: "workers_scripts", type: "edit" },
    { key: "d1", type: "edit" },
    { key: "queues", type: "edit" },
    { key: "workers_r2", type: "edit" },
    { key: "account_settings", type: "read" },
  ]),
  accountId: "*",
  zoneId: "all",
  name: "Hewr",
})}`;

export const isPending = (view: PartsView) => view.parts.some((part) => PENDING.has(part.state));

type About = PartsPlan["about"] | "services";
/** Ask for something that takes a while, and show what comes back. `doing` says what is going on, and in which part of the page. */
export function useWork() {
  const id = useApp((s) => s.current!);
  const [asked, setDoing] = useState<{ about: About; label: string } | null>(null);
  // Also there after leaving the page and coming back, while it is still going on.
  const download = useApp((s) => s.open?.download);
  const doing = download ? { about: "parts" as const, label: `Downloading what Hewr needs, just this once: ${download.done} of ${download.total} MB` } : asked;
  const go = async (about: About, label: string, work: Promise<PartsView>) => {
    setDoing({ about, label });
    const next = await attempt(work);
    setDoing(null);
    if (next && useApp.getState().current === id) useApp.setState({ parts: next });
  };
  return { id, doing, go };
}
export type Work = ReturnType<typeof useWork>;

export const Doing = ({ work, about }: { work: Work; about: About }) =>
  work.doing?.about === about && (
    <p role="status" className="working">
      {work.doing.label}
    </p>
  );

/** What will happen, what it costs, and the one button that makes it so. */
export function Review({ view, plan, work }: { view: PartsView; plan: PartsPlan; work: Work }) {
  const danger = plan.changes.some((change) => change.danger);
  const label = plan.about === "site" ? "This takes a moment…" : "Making the changes…";
  return (
    <section aria-label="What will change" className="space-y-4 rounded-xl border p-4">
      <ul className="space-y-3">
        {plan.changes.map((change) => (
          <li key={change.id}>
            <h3 className={`font-medium ${change.danger ? "text-destructive" : ""}`}>{change.title}</h3>
            <p className="text-muted-foreground">{change.effect}</p>
            <p className="mt-1">
              <span className="font-medium">Cost: </span>
              {change.cost}
            </p>
          </li>
        ))}
      </ul>
      {!work.doing && (
        <div className="flex gap-2">
          <Button
            variant={danger ? "destructive" : "default"}
            onClick={() => work.go(plan.about, label, api("parts.approve", { id: work.id, planId: plan.id }))}
          >
            {plan.approve}
          </Button>
          <Button variant="ghost" onClick={() => useApp.setState({ parts: { ...view, plan: null } })}>
            Not now
          </Button>
        </div>
      )}
    </section>
  );
}

const review = (view: PartsView, { id, go }: Work, remove: string[] = []) =>
  go(
    "parts",
    view.toolsReady ? "Working out what will change…" : "Getting ready…",
    api("parts.plan", { id, remove }),
  );

/** Only there when something waits to be added or removed. */
export function ReviewButton({ view, work }: { view: PartsView; work: Work }) {
  const running = useApp(isRunning);
  if (!view.account || !isPending(view) || work.doing) return null;
  return (
    <Button disabled={running} onClick={() => review(view, work)}>
      See what will change
    </Button>
  );
}

/** `note` replaces what its state is normally called. */
export const PartRow = ({ part, note }: { part: Part; note?: string | undefined }) => (
  <div className="flex min-w-0 flex-1 items-start gap-3">
    <StateIcon state={part.state} />
    <div className="min-w-0 flex-1">
      <p className="truncate font-medium">{part.name}</p>
      <p className="text-muted-foreground">{note ?? STATE[part.state]}</p>
    </div>
  </div>
);

/** What the app uses in the user's own Cloudflare account. Nothing changes until they have read what and what it costs. */
export function Parts({ view, work }: { view: PartsView; work: Work }) {
  const running = useApp(isRunning);
  const { doing } = work;
  const plan = view.plan?.about === "parts" ? view.plan : null;
  return (
    <div className="space-y-3">
      {plan ? (
        <Review view={view} plan={plan} work={work} />
      ) : (
        <ul className="divide-y rounded-xl border">
          {view.parts.map((part) => (
            <li key={part.id} className="flex items-start gap-3 p-3.5">
              <PartRow part={part} />
              {part.state === "unused" && !doing && (
                <Button variant="ghost" size="sm" disabled={running} aria-label={`Delete ${part.name}`} onClick={() => review(view, work, [part.id])}>
                  Delete…
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <Doing work={work} about="parts" />
      {!plan && <ReviewButton view={view} work={work} />}
    </div>
  );
}

function StateIcon({ state }: { state: Part["state"] }) {
  const shared = { size: 16, className: "mt-0.5 shrink-0", "aria-hidden": true };
  if (state === "working") return <CircleCheck {...shared} className={`${shared.className} text-app`} />;
  if (state === "missing" || state === "unfinished" || state === "unknown") return <CircleAlert {...shared} className={`${shared.className} text-destructive`} />;
  return <CircleDashed {...shared} className={`${shared.className} text-muted-foreground`} />;
}

export function Trouble({ problem }: { problem: PartsProblem }) {
  return (
    <Alert variant="destructive" className="rounded-xl px-3.5 py-3">
      <CircleAlert />
      <AlertDescription>
        <p>{problem.text}</p>
        {problem.detail && <Raw label="Details for someone technical" text={problem.detail} />}
      </AlertDescription>
    </Alert>
  );
}

const Raw = ({ label, text }: { label: string; text: string }) => (
  <details className="mt-1">
    <summary>{label}</summary>
    <pre className="selectable mt-1 max-h-40 overflow-auto text-xs whitespace-pre-wrap">{text}</pre>
  </details>
);

export function Connect({ onSignIn, onConnect }: { onSignIn: () => void; onConnect: (token: string) => void }) {
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onConnect(String(new FormData(event.currentTarget).get("token")).trim());
  };
  return (
    <div className="space-y-3">
      <p className="text-muted-foreground">
        Your app goes in your own Cloudflare account, which is free to open. Cloudflare’s page opens in your browser: sign in there and allow Hewr.
      </p>
      <Button onClick={onSignIn}>Connect Cloudflare</Button>
      <details>
        <summary className="text-muted-foreground">Use a key instead</summary>
        <KeyForm submit={submit} />
      </details>
    </div>
  );
}

function KeyForm({ submit }: { submit: (event: FormEvent<HTMLFormElement>) => void }) {
  return (
    <form className="mt-3 space-y-3" onSubmit={submit}>
      <p className="text-muted-foreground">On Cloudflare’s page choose Continue, then Create, and copy the key here.</p>
      <a className={cn(buttonVariants({ variant: "outline" }))} href={KEY_PAGE} target="_blank" rel="noreferrer">
        Get a key from Cloudflare
      </a>
      <Field>
        <FieldLabel htmlFor="cloudflare-key">Key</FieldLabel>
        <div className="flex gap-2">
          <Input id="cloudflare-key" name="token" type="password" required autoComplete="off" aria-describedby="cloudflare-key-help" className="selectable" />
          <Button type="submit" variant="outline">
            Connect
          </Button>
        </div>
        <FieldDescription id="cloudflare-key-help">Kept on this computer and never shown to the AI.</FieldDescription>
      </Field>
    </form>
  );
}

export function History() {
  const id = useApp((s) => s.current!);
  const [entries, setEntries] = useState<readonly PartsLogEntry[] | null>(null);
  return (
    <details
      onToggle={async (e) => {
        if (e.currentTarget.open) setEntries((await attempt(api("parts.history", { id }))) ?? []);
      }}
    >
      <summary className="text-muted-foreground">What happened before</summary>
      <ol className="mt-2 max-h-48 space-y-2 overflow-y-auto">
        {entries?.length === 0 && <li className="text-muted-foreground">Nothing yet.</li>}
        {entries?.map((entry, index) => (
          <li key={index}>
            {entry.text} <span className="text-xs text-muted-foreground">{ago(entry.at)}</span>
            {entry.detail && <Raw label="Details" text={entry.detail} />}
          </li>
        ))}
      </ol>
    </details>
  );
}
