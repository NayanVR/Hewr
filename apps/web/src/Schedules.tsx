import type { PartsView, Schedule } from "@hewr/contracts";
import { cn } from "cn";
import { Clock, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { api, attempt } from "./api.ts";
import { ago } from "./Home.tsx";
import { useApp } from "./store.ts";

/** What the app does without anyone opening it. */
export const Schedules = ({ view }: { view: PartsView }) => (
  <ul className="divide-y rounded-xl border">
    {view.schedules.map((schedule) => (
      <li key={schedule.key} className="p-3.5">
        <ScheduleCard schedule={schedule} view={view} brief />
      </li>
    ))}
  </ul>
);

const HERE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const names = new Intl.ListFormat(undefined, { type: "conjunction" });
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/** "Every Monday and Friday at 9:00 am". The place is only said when it isn't here. */
function whenOf({ at, days, date, zone }: Schedule) {
  const which = days ? `every ${names.format(days.map(capital))}` : date ? `on day ${date} of every month` : "every day";
  const place = zone === HERE ? "" : ` (${zone.split("/").at(-1)!.replaceAll("_", " ")} time)`;
  if (at === "hourly") return `Every hour${days || date ? `, ${which}` : ""}${place}`;
  return `${capital(which)} at ${new Date(`2026-01-01T${at}`).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}${place}`;
}

function howItStands({ online, last }: Schedule) {
  if (online === "offline") return "Starts once your app is online.";
  if (online === "unknown") return "Couldn’t be checked";
  if (online === "waiting") return "Starts once you update your app online.";
  if (!last) return "On. It hasn’t had its first time yet.";
  if (last.state === "running") return "Doing it now";
  if (last.state === "cut") return `Started ${ago(last.at)}, but didn’t finish. Ask in the chat to have it do less at a time.`;
  return last.state === "failed" ? `Last tried ${ago(last.at)}, but it didn’t work.` : `Last done ${ago(last.at)}${last.said ? `: ${last.said}` : "."}`;
}

export const hasFailed = ({ online, last }: Schedule) => online === "on" && (last?.state === "failed" || last?.state === "cut");

/** The same card for each, on the Online page and in the chat: when, how it went, and a way to try it. `brief`: what it does is only a click away. */
export function ScheduleCard({ schedule, view, brief = false }: { schedule: Schedule; view: PartsView; brief?: boolean }) {
  const id = useApp((s) => s.current!);
  const [trying, setTrying] = useState(false);
  const [tried, setTried] = useState<{ worked: boolean; said: string } | null>(null);
  const { key, label, about, last } = schedule;
  const failed = hasFailed(schedule);
  const Icon = failed ? TriangleAlert : Clock;
  const attemptNow = async () => {
    setTrying(true);
    setTried(null);
    setTried((await attempt(api("schedules.try", { id, schedule: key }))) ?? null);
    setTrying(false);
  };
  return (
    <div className="flex items-start gap-3">
      <Icon size={16} aria-hidden className={cn("mt-0.5 shrink-0", failed ? "text-destructive" : schedule.online === "on" ? "text-app" : "text-muted-foreground")} />
      <div className="min-w-0 flex-1 space-y-2">
        <div>
          <h3 className="font-medium">{label}</h3>
          {about && !brief && <p>{about}</p>}
          <p>{whenOf(schedule)}</p>
          <p className="text-muted-foreground">{howItStands(schedule)}</p>
          {failed && last?.said && <Why text={last.said} />}
        </div>
        <details className="text-muted-foreground" open={brief ? undefined : true}>
          <summary>{brief ? "More" : "Try it"}</summary>
          {about && brief && <p className="mt-1">{about}</p>}
          <div className="mt-1 flex flex-wrap items-center gap-x-3">
            <Button variant="outline" size="sm" disabled={trying} onClick={attemptNow}>
              Try it in the preview
            </Button>
            <p>{view.services.some(({ preview }) => preview) ? "This really sends." : "Nothing is really sent."}</p>
          </div>
          <div role="status">
            {trying && <p className="working">Trying it…</p>}
            {tried?.worked && <p className="text-foreground">{tried.said || "Done."}</p>}
            {tried && !tried.worked && (
              <>
                <p className="text-foreground">It didn’t work. Ask in the chat to have it fixed.</p>
                <Why text={tried.said} />
              </>
            )}
          </div>
        </details>
      </div>
    </div>
  );
}

const Why = ({ text }: { text: string }) => (
  <details className="text-muted-foreground">
    <summary>Details</summary>
    <pre className="selectable mt-1 max-h-40 overflow-auto text-xs whitespace-pre-wrap">{text}</pre>
  </details>
);
