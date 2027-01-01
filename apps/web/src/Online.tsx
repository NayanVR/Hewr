import type { PartsView, Used as UsedView } from "@hewr/contracts";
import { ChevronRight, Ellipsis } from "lucide-react";
import { useEffect, useState } from "react";
import { PageTitle, Section } from "@/components/page.tsx";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Leave, OwnAddress } from "./Address.tsx";
import { api, attempt } from "./api.ts";
import { ago } from "./Home.tsx";
import { Connect, Doing, History, isMissing, Parts, Review, SIGNING_IN, SigningIn, Trouble, useWork, type Work } from "./Parts.tsx";
import { hasFailed, Schedules } from "./Schedules.tsx";
import { Services } from "./Services.tsx";
import { useApp } from "./store.ts";
import { type Fix, people, Used, Wrong } from "./Used.tsx";

type Tab = "overview" | "visitors" | "services" | "automatic" | "data";

/** The app on the internet. One thing to look at a time: the overview says what matters now, and each tab has the rest of one subject. */
export function Online({ onFix }: { onFix: Fix }) {
  const view = useApp((s) => s.parts);
  const work = useWork();
  const [chosen, setTab] = useState<Tab>("overview");
  const online = !!view?.account && !!view.site?.url && view.site.state !== "missing";
  const used = useUsed(work.id, online ? view.site!.at : null);
  if (!view) return <PageTitle title="Online">Looking…</PageTitle>;

  const toConnect = view.services.filter((service) => service.online === "needed");
  const failed = view.schedules.filter(hasFailed);
  const missing = view.parts.filter(isMissing);
  const tabs: { key: Tab; name: string; there: boolean; news?: boolean }[] = [
    { key: "overview", name: "Overview", there: true },
    { key: "visitors", name: "Visitors", there: online },
    { key: "services", name: "Services", there: view.services.length > 0, news: toConnect.length > 0 },
    { key: "automatic", name: "Automatic", there: view.schedules.length > 0, news: failed.length > 0 },
    { key: "data", name: "Saved data", there: true, news: missing.length > 0 },
  ];
  const tab = tabs.some(({ key, there }) => key === chosen && there) ? chosen : "overview";

  return (
    <div className="space-y-6 leading-relaxed">
      <PageTitle title="Online" />
      <nav aria-label="Online" className="-mx-2.5 flex flex-wrap gap-1 border-b pb-2">
        {tabs.map(({ key, name, there, news }) =>
          there ? (
            <Button key={key} variant={key === tab ? "secondary" : "ghost"} size="sm" aria-current={key === tab ? "page" : undefined} className={key === tab ? "" : "text-muted-foreground"} onClick={() => setTab(key)}>
              {name}
              {news && (
                <>
                  <span aria-hidden className="size-1.5 rounded-full bg-destructive" />
                  <span className="sr-only">, needs you</span>
                </>
              )}
            </Button>
          ) : null,
        )}
      </nav>
      {view.problem && <Trouble problem={view.problem} />}
      {tab === "overview" && (
        <>
          <Website view={view} work={work} />
          {online && !view.plan && !work.doing && (
            <>
              {used && (
                <Row title={`${people(used.days.at(-1)!.people)} today`} onOpen={() => setTab("visitors")} />
              )}
              {(toConnect.length > 0 || failed.length > 0 || missing.length > 0 || !!used?.wrong.length) && (
                <Section title="Needs you">
                  <div className="space-y-2">
                    {used && used.wrong.length > 0 && <Wrong wrong={used.wrong} onFix={onFix} />}
                    {failed.length > 0 && <Row title={`${failed.map(({ label }) => label).join(", ")} didn’t work`} onOpen={() => setTab("automatic")} />}
                    {missing.length > 0 && <Row title={`${missing.map(({ name }) => name).join(", ")} is gone`} onOpen={() => setTab("data")} />}
                    {toConnect.length > 0 && <Row title={toConnect.length === 1 ? `Connect ${toConnect[0]!.label}` : `Connect ${toConnect.length} services`} more={toConnect.length === 1 ? "" : toConnect.map(({ label }) => label).join(", ")} onOpen={() => setTab("services")} />}
                  </div>
                </Section>
              )}
            </>
          )}
          {online && !view.plan && <OwnAddress view={view} work={work} />}
          {view.account && !work.doing && !view.plan && <History key={view.site?.at ?? "none"} />}
        </>
      )}
      {tab === "visitors" && <Used used={used} />}
      {tab === "services" && <Services view={view} work={work} />}
      {tab === "automatic" && <Schedules view={view} />}
      {tab === "data" && <Data view={view} work={work} onBack={() => setTab("overview")} />}
    </div>
  );
}

/** Looked up again every minute while the page is open. Null when it can't be. */
function useUsed(id: string, at: number | null) {
  const [used, setUsed] = useState<UsedView | null | undefined>();
  useEffect(() => {
    if (at === null) return setUsed(undefined);
    let gone = false;
    const look = async () => {
      const next = await attempt(api("site.used", { id }));
      if (!gone) setUsed((before) => next ?? before ?? null);
    };
    void look();
    const again = setInterval(look, 60_000);
    return () => {
      gone = true;
      clearInterval(again);
    };
  }, [id, at]);
  return used;
}

/** One line that leads to the rest of it. */
const Row = ({ title, more = "", onOpen }: { title: string; more?: string; onOpen: () => void }) => (
  <button type="button" onClick={onOpen} className="flex w-full items-center gap-3 rounded-xl border px-3.5 py-3 text-left hover:bg-muted">
    <span className="min-w-0 flex-1">
      <span className="block font-medium">{title}</span>
      {more && <span className="block truncate text-muted-foreground">{more}</span>}
    </span>
    <ChevronRight size={16} aria-hidden className="shrink-0 text-muted-foreground" />
  </button>
);

const FEW = 3;
/** What people saved, and the way back to how it was. */
function Data({ view, work, onBack }: { view: PartsView; work: Work; onBack: () => void }) {
  const [all, setAll] = useState(false);
  const { id, doing, go } = work;
  return (
    <>
      {view.parts.length > 0 ? <Parts view={view} work={work} /> : <p className="text-muted-foreground">What people type stays on their own device. To share it between people, ask for that in the chat.</p>}
      {view.moments.length > 0 && !doing && !view.busy && !view.plan && (
        <Section title="Go back in time">
          <ul className="divide-y rounded-xl border">
            {view.moments.slice(0, all ? undefined : FEW).map(({ at, what }) => (
              <li key={at} className="flex items-center gap-3 px-3.5 py-2.5">
                <p className="min-w-0 flex-1">
                  {what} <span className="text-muted-foreground" title={new Date(at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}>{ago(at)}</span>
                </p>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Go back: ${what} ${ago(at)}`}
                  onClick={() => {
                    onBack(); // Where the review of it appears.
                    void go("site", "Getting the version from then ready…", api("site.back", { id, at }));
                  }}
                >
                  Go back…
                </Button>
              </li>
            ))}
          </ul>
          {!all && view.moments.length > FEW && (
            <Button variant="ghost" size="sm" className="mt-1 text-muted-foreground" onClick={() => setAll(true)}>
              Show all {view.moments.length}
            </Button>
          )}
        </Section>
      )}
    </>
  );
}

const STATE = { current: "Up to date", behind: "You have changes that aren’t online yet", unknown: "Couldn’t be checked", missing: "It was deleted outside Hewr" };

function Website({ view, work }: { view: PartsView; work: Work }) {
  const { id, doing, go } = work;
  const { site, plan, address } = view;
  const [leaving, setLeaving] = useState(false);
  const prepare = (offline: boolean) => go("site", offline ? "One moment…" : "Getting your app ready…", api("site.plan", { id, offline }));
  const there = site && site.state !== "missing";
  const free = !doing && !view.busy && view.account && plan?.about !== "site";

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          {there && site.url ? (
            <a className="selectable font-medium break-all underline underline-offset-4" href={site.url} target="_blank" rel="noreferrer">
              {site.url.replace("https://", "")}
            </a>
          ) : (
            <p className="font-medium">{there ? "Online" : "Not online yet"}</p>
          )}
          {site && (
            <p className="text-muted-foreground">
              {STATE[site.state]}
              {there && site.at && `. Updated ${ago(site.at)}.`}
            </p>
          )}
          {there && !site.steady && <p className="text-muted-foreground">A new link can take a few minutes to open.</p>}
          {site?.owner && (
            <p className="mt-1">
              It has no owner yet.{" "}
              <a className="font-medium underline underline-offset-4" href={site.owner} target="_blank" rel="noreferrer">
                Choose your name and password
              </a>
            </p>
          )}
        </div>
        {free && site?.state !== "current" && <Button onClick={() => prepare(false)}>{there ? "Update it…" : "Put it online…"}</Button>}
        {free && (
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="ghost" size="icon" className="text-muted-foreground" aria-label="More" />}>
              <Ellipsis />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-64">
              {address?.state === "online" && <DropdownMenuItem onClick={() => setLeaving(true)}>Stop using {address.name}…</DropdownMenuItem>}
              {there && <DropdownMenuItem onClick={() => prepare(true)}>Take it offline…</DropdownMenuItem>}
              <DropdownMenuItem onClick={() => void go("site", "Disconnecting…", api("parts.disconnect", { id }))}>
                <span className="min-w-0">
                  Disconnect Cloudflare
                  <span className="block truncate text-xs text-muted-foreground">{view.account}</span>
                </span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {address && <Leave address={address} work={work} open={leaving} onOpenChange={setLeaving} />}
      {plan?.about === "site" && <Review view={view} plan={plan} work={work} />}
      {doing?.label !== SIGNING_IN && <Doing work={work} about="site" />}
      {!doing && view.busy && (
        <p role="status" className="working">
          Hewr is still working on this…
        </p>
      )}
      {doing?.label === SIGNING_IN && (
        <SigningIn id={id} />
      )}
      {!doing && !view.account && <Connect onSignIn={() => void go("site", SIGNING_IN, api("parts.signIn", { id }))} onConnect={(token) => void go("site", "Checking the key…", api("parts.connect", { id, token }))} />}
    </div>
  );
}
