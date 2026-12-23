import type { Part, PartsLogEntry, PartsProblem, PartsView } from "@hewr/contracts";
import { CircleAlert, CircleCheck, CircleDashed } from "lucide-react";
import { type FormEvent, useState } from "react";
import { api, attempt } from "./api.ts";
import { ago } from "./Home.tsx";
import { useApp } from "./store.ts";

const STATE: Record<Part["state"], string> = {
  new: "Needed. Not added yet.",
  working: "In place",
  unfinished: "Interrupted before it was finished",
  missing: "Gone. It was deleted outside Hewr.",
  unused: "Your app no longer uses it. Kept, with everything in it.",
  leaving: "No longer needed",
  unknown: "Couldn’t be checked",
};
const PENDING = new Set<Part["state"]>(["new", "unfinished", "missing", "leaving"]);
export const needsAttention = (view: PartsView | null) =>
  !!view && (view.problem !== null || view.parts.some((part) => PENDING.has(part.state)));

/** Cloudflare's own page for making a key, already filled in with only what Hewr needs. */
const KEY_PAGE = `https://dash.cloudflare.com/profile/api-tokens?${new URLSearchParams({
  permissionGroupKeys: JSON.stringify([
    { key: "d1", type: "edit" },
    { key: "queues", type: "edit" },
    { key: "workers_r2", type: "edit" },
    { key: "account_settings", type: "read" },
  ]),
  accountId: "*",
  zoneId: "all",
  name: "Hewr",
})}`;

/** What the app uses in the user's own Cloudflare account. Nothing changes until they have read what and what it costs. */
export function Parts({ view }: { view: PartsView }) {
  const id = useApp((s) => s.current!);
  const running = useApp((s) => s.open!.running);
  const [doing, setDoing] = useState<string | null>(null);

  const go = async (label: string, work: Promise<PartsView>) => {
    setDoing(label);
    const next = await attempt(work);
    setDoing(null);
    if (next && useApp.getState().current === id) useApp.setState({ parts: next });
    return next;
  };
  const review = (remove: string[] = []) =>
    go(
      view.toolsReady ? "Working out what will change…" : "Getting ready. The first time downloads about 75 MB, so it can take a few minutes…",
      api.parts.plan.mutate({ id, remove }),
    );

  const pending = view.parts.some((part) => PENDING.has(part.state));
  const { plan } = view;
  const danger = plan?.changes.some((change) => change.danger);

  return (
    <div className="space-y-3">
      {view.problem && <Trouble problem={view.problem} />}

      {plan ? (
        <section aria-label="What will change" className="space-y-3 rounded-lg bg-ground p-3">
          <ul className="space-y-3">
            {plan.changes.map((change) => (
              <li key={change.id}>
                <h3 className={`font-medium ${change.danger ? "text-bad" : ""}`}>{change.title}</h3>
                <p className="text-muted">{change.effect}</p>
                <p className="mt-1">
                  <span className="font-medium">Cost: </span>
                  {change.cost}
                </p>
              </li>
            ))}
          </ul>
          {!doing && (
            <div className="flex gap-2">
              <button
                type="button"
                className={danger ? "btn btn-line text-bad" : "btn btn-main"}
                onClick={() => go("Making the changes…", api.parts.approve.mutate({ id, planId: plan.id }))}
              >
                {danger ? "Delete for good" : "Make these changes"}
              </button>
              <button type="button" className="btn" onClick={() => useApp.setState({ parts: { ...view, plan: null } })}>
                Not now
              </button>
            </div>
          )}
        </section>
      ) : (
        <ul className="space-y-2">
          {view.parts.map((part) => (
            <li key={part.id} className="flex items-start gap-2">
              <StateIcon state={part.state} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-ink">{part.name}</span>
                <span className="block text-muted">{STATE[part.state]}</span>
              </span>
              {part.state === "unused" && !doing && (
                <button type="button" className="btn h-7 px-2" disabled={running} aria-label={`Delete ${part.name}`} onClick={() => review([part.id])}>
                  Delete…
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {doing ? (
        <p role="status" className="working">
          {doing}
        </p>
      ) : (
        <>
          {!view.account && <Connect onConnect={(token) => go("Checking the key…", api.parts.connect.mutate({ id, token }))} />}
          {view.account && pending && !plan && (
            <button type="button" className="btn btn-main" disabled={running} onClick={() => review()}>
              See what will change
            </button>
          )}
          {view.account && (
            <p className="flex items-center gap-2 text-muted">
              <span className="min-w-0 flex-1 truncate">In your Cloudflare account, {view.account}</span>
              <button type="button" className="btn h-7 px-2" onClick={() => go("Disconnecting…", api.parts.disconnect.mutate({ id }))}>
                Disconnect
              </button>
            </p>
          )}
          <History key={plan?.id ?? "none"} />
        </>
      )}
    </div>
  );
}

function StateIcon({ state }: { state: Part["state"] }) {
  const shared = { size: 16, className: "mt-0.5 shrink-0", "aria-hidden": true };
  if (state === "working") return <CircleCheck {...shared} className={`${shared.className} text-accent`} />;
  if (state === "missing" || state === "unfinished" || state === "unknown") return <CircleAlert {...shared} className={`${shared.className} text-bad`} />;
  return <CircleDashed {...shared} className={`${shared.className} text-muted`} />;
}

function Trouble({ problem }: { problem: PartsProblem }) {
  return (
    <div role="alert" className="rounded-lg bg-bad-well p-3 text-bad">
      <p>{problem.text}</p>
      {problem.detail && <Raw label="Details for someone technical" text={problem.detail} />}
    </div>
  );
}

const Raw = ({ label, text }: { label: string; text: string }) => (
  <details className="mt-1">
    <summary>{label}</summary>
    <pre className="selectable mt-1 max-h-40 overflow-auto text-xs whitespace-pre-wrap">{text}</pre>
  </details>
);

function Connect({ onConnect }: { onConnect: (token: string) => Promise<PartsView | undefined> }) {
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void onConnect(String(new FormData(event.currentTarget).get("token")).trim());
  };
  return (
    <form className="space-y-2" onSubmit={submit}>
      <p className="text-muted">
        These go in your own Cloudflare account, which is free to open. Cloudflare gives you a key: on its page choose Continue, then Create, and copy
        it here.
      </p>
      <a className="btn btn-line text-ink" href={KEY_PAGE} target="_blank" rel="noreferrer">
        Get a key from Cloudflare
      </a>
      <label className="block">
        <span className="mb-1 block font-medium">Key</span>
        <span className="flex gap-2">
          <input
            name="token"
            type="password"
            required
            autoComplete="off"
            className="selectable h-8 min-w-0 flex-1 rounded-md border border-control bg-sheet px-2"
          />
          <button type="submit" className="btn btn-main">
            Connect
          </button>
        </span>
      </label>
      <p className="text-xs text-muted">Kept on this computer and never shown to Claude.</p>
    </form>
  );
}

function History() {
  const id = useApp((s) => s.current!);
  const [entries, setEntries] = useState<PartsLogEntry[] | null>(null);
  return (
    <details
      onToggle={async (e) => {
        if (e.currentTarget.open) setEntries((await attempt(api.parts.history.query({ id }))) ?? []);
      }}
    >
      <summary className="text-muted">What happened before</summary>
      <ol className="mt-2 max-h-48 space-y-2 overflow-y-auto">
        {entries?.length === 0 && <li className="text-muted">Nothing yet.</li>}
        {entries?.map((entry, index) => (
          <li key={index}>
            {entry.text} <span className="text-xs text-muted">{ago(entry.at)}</span>
            {entry.detail && <Raw label="Details" text={entry.detail} />}
          </li>
        ))}
      </ol>
    </details>
  );
}
