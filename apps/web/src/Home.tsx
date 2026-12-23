import type { Project } from "@hewr/contracts";
import { Ellipsis } from "lucide-react";
import { useRef } from "react";
import { api, attempt } from "./api.ts";
import { Composer, fill } from "./Composer.tsx";
import { Mark } from "./Mark.tsx";
import { isReady, openProject, refreshProjects, useApp } from "./store.ts";

const IDEAS = [
  ["Tiffin orders", "An order page for my tiffin service. People pick lunch or dinner, veg or non-veg, how many days, and leave their address. I want to see today’s orders in one list."],
  ["Tuition fees", "A fee tracker for my tuition classes. Each student has a batch and a monthly fee. Show me who hasn’t paid this month and how much is due in total."],
  ["Salon bookings", "A booking page for my salon. People choose a service, see its price and how long it takes, and pick a free time. I want a page with the day’s appointments."],
  ["Shop stock", "A stock list for my shop. I add items with a price and quantity, tap plus or minus when I sell or buy, and see what is running low."],
] as const;

export function Home() {
  const input = useRef<HTMLTextAreaElement>(null);
  const projects = useApp((s) => s.projects);

  const start = async (text: string) => {
    if (!isReady(useApp.getState().setup)) {
      useApp.setState({ setupOpen: true });
      return false;
    }
    const project = await attempt(api.projects.create.mutate({ prompt: text }));
    if (project) openProject(project);
    return Boolean(project);
  };

  return (
    <div className="flex h-full flex-col">
      <header className="titlebar drag flex h-12 shrink-0 items-center gap-2 px-4">
        <Mark size={16} />
        <span className="font-semibold">Hewr</span>
        <span className="flex-1" />
        <Account />
      </header>
      <main className="mr-2 mb-2 ml-2 flex-1 overflow-y-auto rounded-2xl border border-edge bg-sheet">
        <div className="mx-auto max-w-2xl px-6 pt-[12vh] pb-16">
          <h1 className="mb-5 text-[28px] leading-tight font-semibold tracking-tight">What do you want to make?</h1>
          <Composer
            large
            draftKey="draft:home"
            inputRef={input}
            label="Describe your app"
            placeholder="Say it the way you’d explain it to a friend: who it’s for, and what they do with it."
            onSend={start}
          />
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span className="mr-1 text-muted">Start from an idea</span>
            {IDEAS.map(([name, text]) => (
              <button key={name} type="button" className="btn btn-line" onClick={() => fill(input.current, text)}>
                {name}
              </button>
            ))}
          </div>

          {projects && projects.length > 0 && (
            <section className="mt-14">
              <h2 className="mb-2 text-base font-semibold">Your apps</h2>
              <ul>
                {projects.map((project) => (
                  <Row key={project.id} project={project} />
                ))}
              </ul>
            </section>
          )}
          {projects?.length === 0 && (
            <p className="mt-14 max-w-[52ch] leading-relaxed text-muted">
              Everything you make is saved in a folder called Hewr on this computer. It’s yours to keep, copy or hand to
              someone else.
            </p>
          )}
        </div>
      </main>
    </div>
  );
}

function Account() {
  const setup = useApp((s) => s.setup);
  if (!setup) return null;
  const plan = setup.plan ? ` ${setup.plan[0]!.toUpperCase()}${setup.plan.slice(1)}` : "";
  return (
    <button type="button" className="btn" onClick={() => useApp.setState({ setupOpen: true })}>
      {!isReady(setup) ? "Finish setting up" : setup.via === "api-key" ? "Using your API key" : `Using your Claude${plan} plan`}
    </button>
  );
}

function Row({ project }: { project: Project }) {
  const menu = `menu-${project.id}`;
  const close = () => document.getElementById(menu)?.hidePopover();
  return (
    <li className="group -mx-3 flex items-center rounded-lg hover:bg-ground">
      <button type="button" className="flex min-w-0 flex-1 items-baseline gap-4 px-3 py-3 text-left" onClick={() => openProject(project)}>
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium">{project.name}</span>
          <span className="block truncate text-muted">{project.lastRequest}</span>
        </span>
        <time className="shrink-0 text-muted tabular-nums" dateTime={new Date(project.updatedAt).toISOString()}>
          {ago(project.updatedAt)}
        </time>
      </button>
      <button type="button" className="btn btn-icon mr-1 text-muted" aria-label={`More for ${project.name}`} popoverTarget={menu}>
        <Ellipsis size={16} />
      </button>
      <div id={menu} popover="auto" className="menu w-64 p-1">
        <button
          type="button"
          className="btn w-full justify-start"
          onClick={() => {
            close();
            void attempt(api.projects.reveal.mutate({ id: project.id }));
          }}
        >
          Show its folder
        </button>
        <button
          type="button"
          className="btn w-full justify-start"
          onClick={async () => {
            close();
            await attempt(api.projects.forget.mutate({ id: project.id }));
            void refreshProjects();
          }}
        >
          Remove from this list
        </button>
        <p className="px-3 pt-1 pb-2 text-xs leading-relaxed text-muted">Removing keeps the folder, and anything in your Cloudflare account.</p>
      </div>
    </li>
  );
}

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
export function ago(at: number) {
  const minutes = Math.round((at - Date.now()) / 60_000);
  if (minutes > -1) return "just now";
  if (minutes > -60) return relative.format(minutes, "minute");
  if (minutes > -60 * 24) return relative.format(Math.round(minutes / 60), "hour");
  return relative.format(Math.round(minutes / 1440), "day");
}
