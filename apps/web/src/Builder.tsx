import { type About, PreviewMessage } from "@hewr/contracts";
import { Option, Schema } from "effect";
import { ArrowLeft, ExternalLink, History, Monitor, MousePointerClick, RotateCw, Smartphone } from "lucide-react";
import { type KeyboardEvent, type PointerEvent, useCallback, useEffect, useRef, useState } from "react";
import { api, attempt } from "./api.ts";
import { Chat } from "./Chat.tsx";
import { Composer } from "./Composer.tsx";
import { needsAttention } from "./Parts.tsx";
import { Preview } from "./Preview.tsx";
import { goHome, isReady, refreshParts, renameProject, useApp } from "./store.ts";
import { Versions } from "./Versions.tsx";
import { Yours } from "./Yours.tsx";

const readMessage = Schema.decodeUnknownOption(PreviewMessage);
const WIDTH = { min: 320, max: 640, start: 400, key: "chat-width" };
const clamp = (n: number) => Math.min(WIDTH.max, Math.max(WIDTH.min, n));

export function Builder() {
  const project = useApp((s) => s.open!.project);
  const running = useApp((s) => s.open!.running);
  const url = useApp((s) => s.open!.preview.url);
  const attention = useApp((s) => needsAttention(s.parts));
  const root = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [phone, setPhone] = useState(false);
  const [picking, setPicking] = useState(false);
  const [about, setAbout] = useState<About | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloads, setReloads] = useState(0);
  /** On a narrow screen only one side fits. */
  const [side, setSide] = useState<"chat" | "preview">("chat");

  const pick = useCallback((on: boolean) => {
    setPicking(on);
    frame.current?.contentWindow?.postMessage({ type: on ? "hewr:pick" : "hewr:pick-stop" }, "*");
    if (on) frame.current?.focus();
  }, []);

  useEffect(() => {
    const listen = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      const data = Option.getOrUndefined(readMessage(event.data));
      if (data?.type === "hewr:error") setError(data.message);
      if (data?.type === "hewr:clear") setError(null);
      if (data?.type === "hewr:cancel") setPicking(false);
      if (data?.type === "hewr:picked") {
        setPicking(false);
        setSide("chat");
        setAbout({
          label: data.label,
          context: `The user pointed at this part of the app in the preview, and means it when they say "this":\n${data.target}`,
        });
        requestAnimationFrame(() => input.current?.focus());
      }
    };
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
  }, []);

  // Any finished change, or going back a version, may have changed what the app needs.
  useEffect(() => {
    if (!running) void refreshParts(project.id);
  }, [running, project.id]);

  useEffect(() => {
    if (!picking) return;
    const cancel = (e: globalThis.KeyboardEvent) => e.key === "Escape" && pick(false);
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  }, [picking, pick]);

  const send = useCallback(
    async (text: string, context?: About | null) => {
      if (!isReady(useApp.getState().setup)) {
        useApp.setState({ setupOpen: true });
        return false;
      }
      const sent = await attempt(
        api("chat.send", { id: project.id, text, ...(context ? { about: context } : {}) }).then(() => true),
      );
      if (sent) setAbout(null);
      return sent ?? false;
    },
    [project.id],
  );

  const fix = () =>
    send("Something in the app isn’t working. Please fix it.", {
      label: "Problem in the preview",
      context: `The preview reported this error:\n${error}`,
    });

  return (
    <div
      ref={root}
      className="flex h-full flex-col"
      style={{ "--chat": `${clamp(Number(localStorage.getItem(WIDTH.key)) || WIDTH.start)}px` } as React.CSSProperties}
    >
      <header className="titlebar drag flex h-12 shrink-0 items-center gap-1 px-2">
        <button type="button" className="btn btn-icon" aria-label="Back to your apps" onClick={goHome}>
          <ArrowLeft size={16} />
        </button>
        <h1 className="min-w-0 shrink">
          <input
            key={project.name}
            aria-label="App name"
            defaultValue={project.name}
            maxLength={60}
            className="selectable field-sizing-content h-8 max-w-full truncate rounded-md px-2 font-semibold outline-none hover:bg-well focus:bg-sheet"
            onBlur={(e) => {
              if (e.target.value.trim()) void renameProject(e.target.value.trim());
              else e.target.value = project.name;
            }}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          />
        </h1>
        <span className="flex-1" />

        <div className="hidden items-center gap-1 min-[760px]:flex">
          <button type="button" className="btn btn-icon" aria-label="Computer size" title="Computer size" aria-pressed={!phone} onClick={() => setPhone(false)}>
            <Monitor size={16} />
          </button>
          <button type="button" className="btn btn-icon" aria-label="Phone size" title="Phone size" aria-pressed={phone} onClick={() => setPhone(true)}>
            <Smartphone size={16} />
          </button>
          <button type="button" className="btn btn-icon" aria-label="Reload the preview" title="Reload the preview" disabled={!url} onClick={() => setReloads((n) => n + 1)}>
            <RotateCw size={16} />
          </button>
          <a
            className={`btn btn-icon ${url ? "" : "pointer-events-none opacity-45"}`}
            aria-label="Open in your browser"
            title="Open in your browser"
            aria-disabled={!url}
            href={url ?? undefined}
            target="_blank"
            rel="noreferrer"
          >
            <ExternalLink size={16} />
          </a>
        </div>
        <button type="button" className="btn" popoverTarget="versions">
          <History size={16} /> Versions
        </button>
        <Versions />
        <button type="button" className="btn btn-line mr-1" popoverTarget="yours">
          What’s yours
          {attention && (
            <span className="size-2 rounded-full bg-bad">
              <span className="sr-only">, something needs you</span>
            </span>
          )}
        </button>
        <Yours />
      </header>

      <div className="flex shrink-0 gap-1 px-2 pb-2 min-[760px]:hidden">
        {(["chat", "preview"] as const).map((name) => (
          <button key={name} type="button" className="btn flex-1" aria-pressed={side === name} onClick={() => setSide(name)}>
            {name === "chat" ? "Chat" : "Preview"}
          </button>
        ))}
      </div>

      <div className="flex min-h-0 flex-1 px-2 pb-2">
        <section
          aria-label="Chat"
          className={`${side === "chat" ? "flex" : "hidden"} w-full min-w-0 flex-col min-[760px]:flex min-[760px]:w-(--chat) min-[760px]:shrink-0`}
        >
          <Chat onSend={send} />
          <Composer
            draftKey={`draft:${project.id}`}
            inputRef={input}
            label="Message"
            placeholder={running ? "Working on it. You can write what’s next." : "What should change?"}
            running={running}
            about={about?.label ?? null}
            onClearAbout={() => setAbout(null)}
            onSend={(text) => send(text, about)}
            onStop={() => void attempt(api("chat.stop", { id: project.id }))}
            tools={
              <button
                type="button"
                className="btn px-2"
                aria-pressed={picking}
                disabled={!url}
                onClick={() => {
                  setSide("preview");
                  pick(!picking);
                }}
              >
                <MousePointerClick size={16} /> {picking ? "Click a part of your app" : "Point at something"}
              </button>
            }
          />
        </section>
        <Divider root={root} />
        <section
          aria-label="Preview"
          className={`${side === "preview" ? "flex" : "hidden"} min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-edge bg-sheet min-[760px]:flex`}
        >
          <Preview key={reloads} ref={frame} phone={phone} />
          {error && !running && (
            <div role="alert" className="flex items-center gap-3 bg-bad-well py-2 pr-2 pl-4 text-bad">
              <span className="flex-1">Something in your app isn’t working.</span>
              <button type="button" className="btn btn-line text-ink" onClick={fix}>
                Fix it
              </button>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

/** Writes the width straight to the page while dragging, so nothing re-renders and the preview stays smooth. */
function Divider({ root }: { root: React.RefObject<HTMLDivElement | null> }) {
  const resize = (el: HTMLElement, width: number) => {
    const next = clamp(width);
    root.current?.style.setProperty("--chat", `${next}px`);
    el.setAttribute("aria-valuenow", String(next));
    localStorage.setItem(WIDTH.key, String(next));
  };
  const width = () => clamp(Number(localStorage.getItem(WIDTH.key)) || WIDTH.start);
  return (
    <div
      role="separator"
      aria-label="Resize chat"
      aria-orientation="vertical"
      aria-valuemin={WIDTH.min}
      aria-valuemax={WIDTH.max}
      aria-valuenow={width()}
      tabIndex={0}
      className="hidden w-2 shrink-0 cursor-col-resize touch-none rounded min-[760px]:block"
      onPointerDown={(e: PointerEvent<HTMLDivElement>) => e.currentTarget.setPointerCapture(e.pointerId)}
      onPointerMove={(e: PointerEvent<HTMLDivElement>) => {
        // The chat starts 8px in from the window, and the pointer sits mid-divider.
        if (e.currentTarget.hasPointerCapture(e.pointerId)) resize(e.currentTarget, e.clientX - 12);
      }}
      onKeyDown={(e: KeyboardEvent<HTMLDivElement>) => {
        const step = { ArrowLeft: -24, ArrowRight: 24 }[e.key];
        if (step) resize(e.currentTarget, width() + step);
      }}
    />
  );
}
