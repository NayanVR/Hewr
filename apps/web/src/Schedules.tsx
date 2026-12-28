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
        <ScheduleCard schedule={schedule} view={view} />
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

/** The same card for each, on the Online page and in the chat: what it does, when, how it went, and a way to try it. */
export function ScheduleCard({ schedule, view }: { schedule: Schedule; view: PartsView }) {
  const id = useApp((s) => s.current!);
  const [trying, setTrying] = useState(false);
  const [tried, setTried] = useState<{ worked: boolean; said: string } | null>(null);
  const { key, label, about, last } = schedule;
  const failed = schedule.online === "on" && (last?.state === "failed" || last?.state === "cut");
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
          {about && <p>{about}</p>}
          <p>{whenOf(schedule)}</p>
          <p className="text-muted-foreground">{howItStands(schedule)}</p>
          {failed && last.said && <Why text={last.said} />}
        </div>
        <div className="border-t pt-2 text-muted-foreground">
          <div className="flex flex-wrap items-center gap-x-2">
            <p className="min-w-40 flex-1">
              {view.services.some(({ preview }) => preview) ? "In the preview you start it yourself. It uses the preview’s own keys, so what it sends is really sent." : "In the preview you start it yourself. Nothing is really sent."}
            </p>
            <Button variant="ghost" size="sm" disabled={trying} onClick={attemptNow}>
              Try it now
            </Button>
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
        </div>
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
