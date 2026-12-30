import type { PartsView } from "@hewr/contracts";
import { PageTitle, Section } from "@/components/page.tsx";
import { Button, buttonVariants } from "@/components/ui/button";
import { cn } from "cn";
import { api, attempt } from "./api.ts";
import { ago } from "./Home.tsx";
import { Connect, Doing, History, Parts, Review, Trouble, useWork, type Work } from "./Parts.tsx";
import { Schedules } from "./Schedules.tsx";
import { Services } from "./Services.tsx";
import { useApp } from "./store.ts";

const SIGNING_IN = "Waiting for you to finish on Cloudflare’s page in your browser…";

/** What the app has outside this computer. The promise of the product, kept where people can check it: what exists, and who holds it. */
export function Online() {
  const view = useApp((s) => s.parts);
  const work = useWork();
  const { id, doing, go } = work;
  const shares = view?.parts.some((part) => part.kind === "database");
  return (
    <div className="space-y-9 leading-relaxed">
      <PageTitle title="Online">
        What your app has on the internet. All of it is in your own accounts, and nothing is added until you’ve seen what it costs.
      </PageTitle>
      {view?.problem && <Trouble problem={view.problem} />}
      <Section title="Your website">{view ? <Website view={view} work={work} /> : <p className="text-muted-foreground">Looking…</p>}</Section>
      <Section title="What your app uses">
        {view && view.parts.length > 0 ? <Parts view={view} work={work} /> : <p className="text-muted-foreground">{view ? "Nothing yet." : "Looking…"}</p>}
      </Section>
      {view && view.services.length > 0 && (
        <Section title="Services it works with">
          <Services view={view} work={work} />
        </Section>
      )}
      {view && view.schedules.length > 0 && (
        <Section title="What it does by itself">
          <Schedules view={view} />
        </Section>
      )}
      <Section title="What people type into it">
        <p className="text-muted-foreground">
          {shares
            ? "Online, it’s kept in your own account, in the parts above. What you type into the preview is only for trying things out, and stays on this computer."
            : "Kept on the device of whoever typed it. If people should see each other’s, ask for that in the chat."}
        </p>
        {view && view.moments.length > 0 && !doing && !view.busy && !view.plan && <Moments view={view} work={work} />}
      </Section>
      {view?.account && !doing && (
        <div className="space-y-3">
          <p className="flex items-center gap-2 text-muted-foreground">
            <span className="min-w-0 flex-1 truncate">In your Cloudflare account, {view.account}</span>
            <Button variant="ghost" size="sm" onClick={() => go("site", "Disconnecting…", api("parts.disconnect", { id }))}>
              Disconnect
            </Button>
          </p>
          <History key={view.plan?.id ?? view.site?.at ?? "none"} />
        </div>
      )}
    </div>
  );
}

/** The review of it appears at the top, with the website, because it is about that too. */
const Moments = ({ view, work: { id, go } }: { view: PartsView; work: Work }) => (
  <details className="mt-3">
    <summary className="text-muted-foreground">Go back to an earlier moment</summary>
    <p className="mt-2 text-muted-foreground">Hewr notes how everything was each time your app changes online, and keeps that for 30 days. You see first what going back does.</p>
    <ul className="mt-3 divide-y rounded-xl border">
      {view.moments.map(({ at, what }) => (
        <li key={at} className="flex items-center gap-3 p-3.5">
          <p className="min-w-0 flex-1">
            {what} <span className="text-muted-foreground">{ago(at)}, {new Date(at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}</span>
          </p>
          <Button
            variant="ghost"
            size="sm"
            aria-label={`Go back: ${what} ${ago(at)}`}
            onClick={() => {
              document.getElementById("website")?.scrollIntoView({ block: "center" });
              void go("site", "Getting the version from then ready…", api("site.back", { id, at }));
            }}
          >
            Go back…
          </Button>
        </li>
      ))}
    </ul>
  </details>
);

function Website({ view, work }: { view: PartsView; work: Work }) {
  const { id, doing, go } = work;
  const { site, plan } = view;
  const prepare = (offline: boolean) => go("site", offline ? "One moment…" : "Getting your app ready…", api("site.plan", { id, offline }));
  const there = site && site.state !== "missing";

  return (
    <div id="website" className="space-y-3">
      {site?.state === "missing" && <p className="text-muted-foreground">Gone. It was deleted outside Hewr.</p>}
      {!site && <p className="text-muted-foreground">Not online yet.</p>}
      {there && (
        <div className="rounded-xl border p-3.5">
          {site.url && (
            <a className="selectable font-medium break-all underline underline-offset-4" href={site.url} target="_blank" rel="noreferrer">
              {site.url.replace("https://", "")}
            </a>
          )}
          <p className="text-muted-foreground">
            {
              {
                current: "Up to date",
                behind: "Your app has changed since you put it online",
                unknown: "Couldn’t be checked",
              }[site.state as "current" | "behind" | "unknown"]
            }
            {site.at && `. Last updated ${ago(site.at)}.`}
          </p>
          {!site.steady && <p className="text-muted-foreground">The link may not open everywhere yet. Cloudflare can take a few minutes with a new one.</p>}
        </div>
      )}
      {plan?.about === "site" && <Review view={view} plan={plan} work={work} />}
      <Doing work={work} about="site" />
      {!doing && view.busy && (
        <p role="status" className="working">
          Hewr is still working on this…
        </p>
      )}
      {doing?.label === SIGNING_IN && (
        <div className="flex gap-2">
          <a className={cn(buttonVariants({ variant: "outline" }))} href="http://localhost:8976/" target="_blank" rel="noreferrer">
            Open the page again
          </a>
          <Button variant="ghost" onClick={() => void attempt(api("parts.disconnect", { id }))}>
            Cancel
          </Button>
        </div>
      )}
      {!doing && !view.account && <Connect onSignIn={() => void go("site", SIGNING_IN, api("parts.signIn", { id }))} onConnect={(token) => void go("site", "Checking the key…", api("parts.connect", { id, token }))} />}
      {!doing && !view.busy && view.account && plan?.about !== "site" && (
        <>
          <div className="flex flex-wrap gap-2">
            {site?.state !== "current" && (
              <Button onClick={() => prepare(false)}>
                {there ? "Update it…" : "Put it online…"}
              </Button>
            )}
            {there && (
              <Button variant="ghost" onClick={() => prepare(true)}>
                Take it offline…
              </Button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
