import type { PartsView } from "@hewr/contracts";
import { PageTitle, Section } from "@/components/page.tsx";
import { Button, buttonVariants } from "@/components/ui/button";
import { cn } from "cn";
import { api, attempt } from "./api.ts";
import { ago } from "./Home.tsx";
import { Connect, Doing, History, isPending, Parts, Review, Trouble, useWork, type Work } from "./Parts.tsx";
import { Schedules } from "./Schedules.tsx";
import { Services } from "./Services.tsx";
import { useApp } from "./store.ts";

/** Cloudflare gives a new address its certificate only after the app is there; until then browsers show a security error. */
const NEW_LINK = 30 * 60_000;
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

function Website({ view, work }: { view: PartsView; work: Work }) {
  const { id, doing, go } = work;
  const { site, plan } = view;
  const prepare = (offline: boolean) => go("site", offline ? "One moment…" : "Getting your app ready…", api("site.plan", { id, offline }));
  const there = site && site.state !== "missing";

  return (
    <div className="space-y-3">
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
          {/* ponytail: goes by the clock. Ask the address itself if people still open it too early. */}
          {site.url && site.at && Date.now() - site.at < NEW_LINK && (
            <p className="text-muted-foreground">If the link doesn’t open yet, try again in a few minutes. A new one takes a while to start working.</p>
          )}
        </div>
      )}
      {plan?.about === "site" && <Review view={view} plan={plan} work={work} />}
      <Doing work={work} about="site" />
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
      {!doing && view.account && plan?.about !== "site" && (
        <>
          {site?.state !== "current" && isPending(view) && <p className="text-muted-foreground">First add what your app uses, below.</p>}
          <div className="flex flex-wrap gap-2">
            {site?.state !== "current" && (
              <Button disabled={isPending(view)} onClick={() => prepare(false)}>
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
