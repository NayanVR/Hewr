import type { ChatItem, NeedChange, PartsView } from "@hewr/contracts";
import { Globe, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Doing, isPending, PartRow, Review, ReviewButton, useWork, type Work } from "./Parts.tsx";
import { ScheduleCard } from "./Schedules.tsx";
import { ServiceCard } from "./Services.tsx";
import { useApp } from "./store.ts";

/** What a message changed about what the app needs, right where it happened. The state is always today's, also on an old card. */
export function Needs({ item, latest }: { item: Extract<ChatItem, { kind: "needs" }>; latest: boolean }) {
  const view = useApp((s) => s.parts);
  const work = useWork();
  if (!view) return null; // For a moment, while it is looked up.
  const { quiet, loud } = Object.groupBy(item.changes, ({ change }) => (change === "grown" || change === "dropped" ? "quiet" : "loud"));
  const plan = latest && view.plan?.about === "parts" ? view.plan : null;
  const online = view.site !== null && view.site.state !== "missing";
  const parts = loud?.some(({ id }) => !/^(service|schedule)\./.test(id)) ?? false;

  return (
    <div className="space-y-3 leading-relaxed">
      {loud && (
        <ul className="divide-y rounded-xl border">
          {loud.map((change) => (
            <li key={`${change.id} ${change.change}`} className="p-3.5">
              <Loud change={change} view={view} work={work} online={online} />
            </li>
          ))}
        </ul>
      )}
      {quiet?.map(({ id, name, change }) => (
        <p key={id} className="text-muted-foreground">
          {change === "grown"
            ? `${name} has room for something new. What’s saved in it stays.`
            : id.startsWith("schedule.")
              ? `Your app no longer does this by itself: ${name}.`
              : id.startsWith("service.") || id.startsWith("queue.")
              ? `Your app no longer uses ${name}.`
              : `Your app no longer uses ${name}. It’s kept, with everything in it.`}
        </p>
      ))}
      {plan && <Review view={view} plan={plan} work={work} />}
      {latest && <Doing work={work} about="parts" />}
      {latest && parts && online && !plan && <ReviewButton view={view} work={work} />}
      {latest && loud && !(online && isPending(view)) && view.site?.state !== "current" && (
        <Button variant="outline" onClick={() => useApp.setState({ page: "online" })}>
          <Globe />
          {online ? "Update it online…" : "Put it online…"}
        </Button>
      )}
    </div>
  );
}

function Loud({ change: { id, name, change }, view, work, online }: { change: NeedChange; view: PartsView; work: Work; online: boolean }) {
  if (change === "risky") {
    return (
      <div className="flex items-start gap-3">
        <TriangleAlert size={16} aria-hidden className="mt-0.5 shrink-0 text-destructive" />
        <div>
          <h3 className="font-medium">{name}: saved information may change</h3>
          <p className="text-muted-foreground">
            This could change or remove what people have already saved. Nothing has happened to your app online, and nothing will until you update it and say yes. Ask here what it does
            before you do.
          </p>
        </div>
      </div>
    );
  }
  const service = view.services.find(({ key }) => id === `service.${key}`);
  if (service) return <ServiceCard service={service} work={work} />;
  const schedule = view.schedules.find(({ key }) => id === `schedule.${key}`);
  if (schedule) return <ScheduleCard schedule={schedule} view={view} />;
  const part = view.parts.find((p) => p.id === id);
  if (part) return <PartRow part={part} note={online || part.state !== "new" ? undefined : "Works in the preview. It’s added to your own account when you put your app online."} />;
  return <p className="text-muted-foreground">{name} was added here. Your app no longer uses it.</p>;
}
