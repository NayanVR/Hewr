import type { ListedProject } from "@hewr/contracts";
import { Archive, ArchiveRestore, Copy, Ellipsis, FolderOpen, Pin, PinOff, Search, Settings2 } from "lucide-react";
import { useRef, useState } from "react";
import { AppTile } from "@/components/app-tile.tsx";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { api, attempt } from "./api.ts";
import { Composer, fill } from "./Composer.tsx";
import { Bar } from "./Sidebar.tsx";
import { copyProject, hasNews, isReady, openProject, updateProject, useApp, workingIn } from "./store.ts";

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
    const project = await attempt(api("projects.create", { prompt: text }));
    if (project) openProject(project);
    return Boolean(project);
  };

  return (
    <main className="sheet flex min-h-0 flex-1 flex-col">
      <Bar />
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto max-w-2xl px-6 pt-[10vh] pb-16">
          <h1 className="mb-6 text-[32px] leading-tight font-semibold tracking-[-0.03em]">What do you want to make?</h1>
          <Composer
            large
            draftKey="draft:home"
            inputRef={input}
            label="Describe your app"
            placeholder="Say it the way you’d explain it to a friend: who it’s for, and what they do with it."
            onSend={start}
          />
          <div className="mt-4 flex flex-wrap items-center gap-1.5">
            <span className="mr-1.5 text-muted-foreground">Start from an idea</span>
            {IDEAS.map(([name, text]) => (
              <Button key={name} variant="secondary" className="rounded-full px-3" onClick={() => fill(input.current, text)}>
                {name}
              </Button>
            ))}
          </div>

          {projects && projects.length > 0 && <Apps projects={projects} />}
          {projects?.length === 0 && (
            <p className="mt-14 max-w-[52ch] leading-relaxed text-muted-foreground">
              Everything you make is saved in a folder called Hewr on this computer. It’s yours to keep, copy or hand to
              someone else.
            </p>
          )}
        </div>
      </div>
    </main>
  );
}

/** Below this many, looking is quicker than searching. */
const SEARCH_FROM = 6;

function Apps({ projects }: { projects: readonly ListedProject[] }) {
  const [search, setSearch] = useState("");
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const found = projects.filter(({ name, lastRequest }) => words.every((word) => `${name} ${lastRequest}`.toLowerCase().includes(word)));
  const current = found.filter((project) => !project.archived);
  const away = found.filter((project) => project.archived);
  return (
    <section className="mt-14">
      <div className="mb-2 flex h-8 items-center gap-4">
        <h2 className="flex-1 text-base font-semibold">Your apps</h2>
        {projects.length >= SEARCH_FROM && (
          <label className="relative w-56">
            <Search size={14} className="absolute top-2.25 left-2.5 text-muted-foreground" />
            <Input type="search" aria-label="Search your apps" placeholder="Search" className="selectable pl-8" value={search} onChange={(e) => setSearch(e.target.value)} />
          </label>
        )}
      </div>
      <ul>
        {current.map((project) => (
          <Row key={project.id} project={project} />
        ))}
      </ul>
      {search && found.length === 0 && <p className="text-muted-foreground">No app matches “{search}”.</p>}
      {away.length > 0 && (
        <details key={String(words.length > 0)} open={words.length > 0} className="mt-4">
          <summary className="text-muted-foreground">Put away ({away.length})</summary>
          <ul className="mt-2">
            {away.map((project) => (
              <Row key={project.id} project={project} />
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function Row({ project }: { project: ListedProject }) {
  const working = workingIn(project);
  return (
    <li className="group -mx-3 flex items-center rounded-xl transition-colors hover:bg-muted">
      <button type="button" className="flex min-w-0 flex-1 items-center gap-3.5 rounded-xl px-3 py-2.5 text-left" onClick={() => openProject(project)}>
        <AppTile name={project.name} order={project.order} className="size-10 rounded-xl text-base" />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5 font-medium">
            <span className="truncate">{project.name}</span>
            {hasNews(project) && (
              <span className="size-2 shrink-0 rounded-full bg-foreground">
                <span className="sr-only">, something new</span>
              </span>
            )}
            {project.pinned && <Pin size={13} aria-label="Pinned" className="shrink-0 text-muted-foreground" />}
          </span>
          <span className="block truncate text-muted-foreground">{project.lastRequest}</span>
        </span>
        {working > 0 ? (
          <span className="working shrink-0 font-medium">{working === 1 ? "Working…" : `${working} chats working…`}</span>
        ) : (
          <time className="shrink-0 text-muted-foreground tabular-nums" dateTime={new Date(project.updatedAt).toISOString()}>
            {ago(project.updatedAt)}
          </time>
        )}
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="ghost" size="icon" className="mr-2 text-muted-foreground" aria-label={`More for ${project.name}`} />}>
          <Ellipsis />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          {!project.archived && (
            <DropdownMenuItem onClick={() => void updateProject(project, { pinned: !project.pinned })}>
              {project.pinned ? <PinOff /> : <Pin />} {project.pinned ? "Unpin" : "Pin to the top"}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onClick={() => openProject(project, "settings")}>
            <Settings2 /> Settings
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => void copyProject(project.id)}>
            <Copy /> Make a copy
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => void attempt(api("projects.reveal", { id: project.id }))}>
            <FolderOpen /> Show its folder
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => void updateProject(project, { archived: !project.archived })}>
            {project.archived ? <ArchiveRestore /> : <Archive />} {project.archived ? "Bring back" : "Put away"}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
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
