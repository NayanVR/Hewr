import type { ListedProject } from "@hewr/contracts";
import { cn } from "cn";
import { Globe, Hammer, History, House, type LucideIcon, PanelLeft, Plus, Settings2 } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AppTile } from "@/components/app-tile.tsx";
import { IconButton } from "@/components/icon-button.tsx";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Chats } from "./Chats.tsx";
import { Mark } from "./Mark.tsx";
import { needsAttention } from "./Parts.tsx";
import { goHome, hasNews, hueOf, isReady, openProject, type Page, useApp, workingIn } from "./store.ts";

const PAGES: readonly [Page, string, LucideIcon][] = [
  ["build", "Build", Hammer],
  ["online", "Online", Globe],
  ["versions", "Versions", History],
  ["settings", "Settings", Settings2],
];
const close = () => useApp.setState({ drawer: false });

/**
 * One panel for home and one for each app, side by side. Swiping is the browser's own scrolling and snapping, so it
 * follows the fingers; the app opens once a panel has come to rest. In a narrow window it is a drawer.
 */
export function Sidebar() {
  const projects = useApp((s) => s.projects);
  const current = useApp((s) => s.current);
  const drawer = useApp((s) => s.drawer);
  const apps = useMemo(
    () => (projects ?? []).filter((p) => !p.archived || p.id === current).sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.order - b.order),
    [projects, current],
  );
  const at = apps.findIndex((p) => p.id === current) + 1;
  /** The panel nearest to rest, which during a swipe is not yet the one that is open. */
  const [near, setNear] = useState(at);
  const pager = useRef<HTMLDivElement>(null);
  /** Only a person's scrolling opens an app; scrolling that follows from opening one must not. */
  const byHand = useRef(false);
  const shown = useRef({ at, current });

  const turnTo = (index: number, behavior: ScrollBehavior) => {
    byHand.current = false;
    pager.current!.scrollTo({ left: index * pager.current!.clientWidth, behavior });
  };
  useLayoutEffect(() => {
    const smooth = shown.current.current !== current && !matchMedia("(prefers-reduced-motion: reduce)").matches;
    shown.current = { at, current };
    setNear(at);
    turnTo(at, smooth ? "smooth" : "instant");
  }, [at, current]);

  // The window takes the colour of the app being swiped to, as soon as most of it is in view.
  const order = apps[near - 1]?.order;
  useLayoutEffect(() => {
    const { style } = document.documentElement;
    style.setProperty("--tint", order === undefined ? "0" : "1");
    if (order !== undefined) style.setProperty("--hue", String(hueOf(order)));
  }, [order]);

  useEffect(() => {
    if (!drawer) return;
    const escape = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [drawer]);

  const resting = () => Math.min(apps.length, Math.round(pager.current!.scrollLeft / pager.current!.clientWidth));
  const hand = () => void (byHand.current = true);

  return (
    <>
      {drawer && <div aria-hidden className="fixed inset-0 z-30 bg-black/25 min-[1100px]:hidden" onClick={close} />}
      <aside
        aria-label="Your apps"
        className={cn(
          "flex w-60 shrink-0 flex-col bg-sidebar text-sidebar-foreground transition-[translate,visibility,background-color] duration-300 ease-out",
          "max-[1099px]:fixed max-[1099px]:inset-y-0 max-[1099px]:left-0 max-[1099px]:z-40 max-[1099px]:shadow-float",
          !drawer && "max-[1099px]:invisible max-[1099px]:-translate-x-full",
        )}
        onClick={(e) => (e.target as Element).closest("[data-go]") && close()}
      >
        <div className="drag h-12 shrink-0" />
        <div
          ref={pager}
          className="flex min-h-0 flex-1 snap-x snap-mandatory overflow-x-auto overflow-y-hidden overscroll-x-contain [scrollbar-width:none]"
          onWheel={hand}
          onTouchMove={hand}
          onKeyDown={hand}
          onScroll={() => byHand.current && setNear(resting())}
          onScrollEnd={() => {
            if (!byHand.current) return;
            byHand.current = false;
            const index = resting();
            if (index === at) return;
            // Settings are saved on leaving a field, and swiping away does not leave it.
            (document.activeElement as HTMLElement | null)?.blur();
            if (index === 0) goHome();
            else openProject(apps[index - 1]!);
          }}
        >
          <Panel open={at === 0} name="Hewr" icon={<Mark size={16} />}>
            <HomeItems />
          </Panel>
          {apps.map((project, index) => (
            <Panel key={project.id} open={index + 1 === at} name={project.name}>
              {/* Only what can come into view, so that many apps cost nothing. */}
              {Math.abs(index + 1 - near) <= 1 && <AppItems project={project} />}
            </Panel>
          ))}
        </div>
        <nav aria-label="Switch app" className="flex shrink-0 items-center gap-0.5 p-2">
          <IconButton label="Home" side="top" className={cn("hover:bg-sidebar-hover", near === 0 && "bg-sidebar-accent")} aria-current={near === 0 || undefined} onClick={goHome}>
            <House />
          </IconButton>
          <div className="flex min-w-0 flex-1 gap-1.5 overflow-x-auto p-1.5 [scrollbar-width:none]">
            {apps.map((project, index) => (
              <Tile key={project.id} project={project} near={index + 1 === near} />
            ))}
          </div>
          <IconButton label="New app" side="top" className="hover:bg-sidebar-hover" data-go onClick={goHome}>
            <Plus />
          </IconButton>
        </nav>
      </aside>
    </>
  );
}

const Panel = ({ open, name, icon, children }: { open: boolean; name: string; icon?: ReactNode; children: ReactNode }) => (
  <div inert={!open} className="w-full shrink-0 snap-start snap-always overflow-y-auto px-2 pb-2 [scrollbar-width:none]">
    <h2 className="flex items-center gap-2 px-2 pb-3 text-base font-semibold tracking-tight">
      {icon}
      <span className="truncate">{name}</span>
    </h2>
    {children}
  </div>
);

/** How every row in the sidebar looks, whatever is in it. */
export const row = (current: boolean) => cn("rounded-lg transition-colors", current ? "bg-sidebar-accent shadow-xs" : "hover:bg-sidebar-hover");

function Item({ icon: Icon, label, current, dot, onClick }: { icon: LucideIcon; label: string; current: boolean; dot?: boolean; onClick: () => void }) {
  return (
    <li>
      <button
        type="button"
        data-go
        className={cn("flex h-8 w-full items-center gap-2.5 px-2 font-medium", row(current))}
        aria-current={current ? "page" : undefined}
        onClick={onClick}
      >
        <Icon size={16} className={current ? "" : "text-sidebar-muted"} /> {label}
        {dot && (
          <span className="ml-auto size-2 rounded-full bg-destructive">
            <span className="sr-only">, something needs you</span>
          </span>
        )}
      </button>
    </li>
  );
}

function HomeItems() {
  const setup = useApp((s) => s.setup);
  return (
    <ul className="space-y-0.5">
      <Item icon={House} label="Your apps" current onClick={goHome} />
      <Item
        icon={Settings2}
        label={setup && !isReady(setup) ? "Finish setting up" : "Settings"}
        current={false}
        dot={setup !== null && !isReady(setup)}
        onClick={() => useApp.setState({ setupOpen: true })}
      />
    </ul>
  );
}

function AppItems({ project }: { project: ListedProject }) {
  const open = useApp((s) => s.current === project.id);
  const page = useApp((s) => s.page);
  const attention = useApp((s) => needsAttention(s.parts));
  return (
    <>
      <ul className="space-y-0.5">
        {PAGES.map(([name, label, icon]) => (
          <Item
            key={name}
            icon={icon}
            label={label}
            current={name === (open ? page : "build")}
            dot={open && name === "online" && attention}
            onClick={() => useApp.setState({ page: name })}
          />
        ))}
      </ul>
      <Chats chats={project.chats} />
    </>
  );
}

function Tile({ project, near }: { project: ListedProject; near: boolean }) {
  const tile = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (near) tile.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [near]);
  const working = workingIn(project) > 0;
  const news = hasNews(project);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            ref={tile}
            type="button"
            aria-label={`${project.name}${working ? ", working" : news ? ", something new" : ""}`}
            aria-current={near || undefined}
            className={cn("relative rounded-lg transition-[scale,box-shadow] active:scale-95", near && "ring-2 ring-foreground ring-offset-2 ring-offset-sidebar")}
            onClick={() => useApp.getState().current !== project.id && openProject(project)}
          />
        }
      >
        <AppTile name={project.name} order={project.order} />
        {(working || news) && (
          <span className={cn("absolute -top-1 -right-1 size-2.5 rounded-full border-2 border-sidebar bg-foreground", working && "animate-pulse")} />
        )}
      </TooltipTrigger>
      <TooltipContent>{project.name}</TooltipContent>
    </Tooltip>
  );
}

/** The strip along the top of a sheet. It moves the window, and in a narrow one it opens the sidebar. */
export const Bar = ({ className, menu = true, children }: { className?: string; menu?: boolean; children?: ReactNode }) => (
  <header className={cn("drag flex h-11 shrink-0 items-center gap-1 px-2", menu && "bar-first", className)}>
    {menu && (
      <IconButton label="Your apps and chats" className="min-[1100px]:hidden" onClick={() => useApp.setState({ drawer: true })}>
        <PanelLeft />
      </IconButton>
    )}
    {children}
  </header>
);
