import { type About, PreviewMessage } from "@hewr/contracts";
import { Option, Schema } from "effect";
import { ExternalLink, Monitor, MousePointerClick, RotateCw, Smartphone } from "lucide-react";
import { type KeyboardEvent, type PointerEvent, useCallback, useEffect, useRef, useState } from "react";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { IconButton } from "@/components/icon-button.tsx";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { api, attempt } from "./api.ts";
import { AppSettings } from "./AppSettings.tsx";
import { Chat } from "./Chat.tsx";
import { Composer } from "./Composer.tsx";
import { Online } from "./Online.tsx";
import { Preview } from "./Preview.tsx";
import { Bar } from "./Sidebar.tsx";
import { chatOf, isReady, isRunning, refreshParts, useApp } from "./store.ts";
import { Versions } from "./Versions.tsx";

const readMessage = Schema.decodeUnknownOption(PreviewMessage);
const WIDTH = { min: 320, max: 640, start: 400, key: "chat-width" };
const MODELS = [
  { value: null, label: "Usual Claude" },
  { value: "opus", label: "Opus" },
  { value: "sonnet", label: "Sonnet" },
  { value: "haiku", label: "Haiku" },
] as const;
const clamp = (n: number) => Math.min(WIDTH.max, Math.max(WIDTH.min, n));

export function Builder() {
  const project = useApp((s) => s.current!);
  const page = useApp((s) => s.page);
  const id = useApp((s) => s.open!.chat);
  const chat = useApp(chatOf);
  const running = useApp(isRunning);
  const working = useApp((s) => s.open!.chats.filter((c) => c.running).length);
  const url = useApp((s) => s.open!.preview.url);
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

  // What was pointed at, or went wrong, was in another chat's copy of the app.
  useEffect(() => {
    setAbout(null);
    setError(null);
    setPicking(false);
  }, [id]);

  // Any chat that finishes may have changed what the app needs.
  useEffect(() => void refreshParts(project), [working, project]);

  useEffect(() => {
    if (!picking) return;
    const cancel = (e: globalThis.KeyboardEvent) => e.key === "Escape" && pick(false);
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  }, [picking, pick]);

  const send = useCallback(
    async (text: string, context?: About | null) => {
      if (!id) return false;
      if (!isReady(useApp.getState().setup)) {
        useApp.setState({ setupOpen: true });
        return false;
      }
      const sent = await attempt(
        api("chat.send", { chat: id, text, ...(context ? { about: context } : {}) }).then(() => true),
      );
      if (sent) setAbout(null);
      return sent ?? false;
    },
    [id],
  );

  const fix = () =>
    send("Something in the app isn’t working. Please fix it.", {
      label: "Problem in the preview",
      context: `The preview reported this error:\n${error}`,
    });

  return (
    <div
      ref={root}
      className="flex min-h-0 flex-1 flex-col"
      style={{ "--chat": `${clamp(Number(localStorage.getItem(WIDTH.key)) || WIDTH.start)}px` } as React.CSSProperties}
    >
      <div className={`${page === "build" ? "flex" : "hidden"} shrink-0 gap-1 pb-1.5 min-[760px]:hidden`}>
        {(["chat", "preview"] as const).map((name) => (
          <Button key={name} variant={side === name ? "secondary" : "ghost"} className="flex-1" aria-pressed={side === name} onClick={() => setSide(name)}>
            {name === "chat" ? "Chat" : "Preview"}
          </Button>
        ))}
      </div>

      {page !== "build" && (
        <main key={page} className="sheet flex min-h-0 flex-1 flex-col">
          <Bar />
          <div className="flex-1 overflow-y-auto">
            <div className="mx-auto max-w-xl animate-in px-6 pt-8 pb-16 duration-300 fade-in-0 slide-in-from-bottom-2">{page === "online" ? <Online /> : page === "versions" ? <Versions /> : <AppSettings />}</div>
          </div>
        </main>
      )}
      {/* Only hidden while another page is open, so the preview keeps what was being done in it. */}
      <div className={`${page === "build" ? "flex" : "hidden"} min-h-0 flex-1`}>
        <section
          aria-label="Chat"
          className={`${side === "chat" ? "flex" : "hidden"} sheet w-full min-w-0 flex-col min-[760px]:flex min-[760px]:w-(--chat) min-[760px]:shrink-0`}
        >
          <Bar>
            <h1 className="min-w-0 flex-1 truncate px-2 font-semibold">{chat && (chat.title || "New chat")}</h1>
          </Bar>
          <Chat key={id} onSend={send} />
          {chat?.unjoined && !running && <Unfinished key={`unfinished-${chat.id}`} chat={chat.id} />}
          <div className="p-2.5 pt-0">
          <Composer
            key={`write-${id}`}
            draftKey={`draft:${id}`}
            inputRef={input}
            label="Message"
            placeholder={running ? "Working on it. You can write what’s next." : "What should change?"}
            running={running}
            about={about?.label ?? null}
            onClearAbout={() => setAbout(null)}
            onSend={(text) => send(text, about)}
            onStop={() => void attempt(api("chat.stop", { chat: id! }))}
            tools={
              <>
                <Button
                  variant="ghost"
                  className="rounded-full text-muted-foreground aria-pressed:bg-accent aria-pressed:text-foreground"
                  aria-label="Point at something"
                  aria-pressed={picking}
                  disabled={!url}
                  onClick={() => {
                    setSide("preview");
                    pick(!picking);
                  }}
                >
                  <MousePointerClick /> <span className="@max-[340px]:hidden">{picking ? "Click a part of it" : "Point at something"}</span>
                </Button>
                <Select items={MODELS} value={chat?.model ?? null} disabled={!chat} onValueChange={(model) => void attempt(api("chat.update", { chat: id!, model }))}>
                  <SelectTrigger
                    aria-label="Which Claude works in this chat"
                    className="rounded-full border-transparent text-muted-foreground hover:bg-muted dark:bg-transparent dark:hover:bg-muted"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent side="top" align="start" alignItemWithTrigger={false}>
                    {MODELS.map((model) => (
                      <SelectItem key={model.label} value={model.value}>
                        {model.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </>
            }
          />
          </div>
        </section>
        <Divider root={root} />
        <section
          aria-label="Preview"
          className={`${side === "preview" ? "flex" : "hidden"} sheet min-w-0 flex-1 flex-col min-[760px]:flex`}
        >
          <Bar menu={false} className="bar-last border-b">
            <ToggleGroup aria-label="Size of the preview" spacing={0} value={[phone ? "phone" : "computer"]} onValueChange={([size]) => size && setPhone(size === "phone")}>
              <ToggleGroupItem value="computer" aria-label="Computer size" title="Computer size" className="rounded-lg!">
                <Monitor />
              </ToggleGroupItem>
              <ToggleGroupItem value="phone" aria-label="Phone size" title="Phone size" className="rounded-lg!">
                <Smartphone />
              </ToggleGroupItem>
            </ToggleGroup>
            <span className="flex-1" />
            <IconButton label="Reload the preview" disabled={!url} onClick={() => setReloads((n) => n + 1)}>
              <RotateCw />
            </IconButton>
            <IconButton label="Open in your browser" disabled={!url} onClick={() => window.open(url!, "_blank", "noreferrer")}>
              <ExternalLink />
            </IconButton>
          </Bar>
          <Preview key={reloads} ref={frame} phone={phone} />
          {error && !running && (
            <div role="alert" className="flex items-center gap-3 border-t py-2 pr-2 pl-4 font-medium text-destructive">
              <span className="flex-1">Something in your app isn’t working.</span>
              <Button onClick={fix}>Fix it</Button>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

/** Claude was stopped, or cut off. Nothing half done goes into the app unless the user says so. */
function Unfinished({ chat }: { chat: string }) {
  return (
    <div role="status" className="mx-2.5 mb-2 rounded-xl border px-3.5 py-3 leading-relaxed">
      <p>This isn’t finished, so it isn’t in your app yet. Write to carry on, or choose:</p>
      <div className="mt-2.5 flex flex-wrap gap-2">
        <Button variant="outline" onClick={() => void attempt(api("chat.join", { chat }))}>
          Add it as it is
        </Button>
        <AlertDialog>
          <AlertDialogTrigger render={<Button variant="ghost" />}>Throw it away</AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Throw this work away?</AlertDialogTitle>
              <AlertDialogDescription>What Claude did since your last message is deleted for good. Your app stays as it is.</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Keep it</AlertDialogCancel>
              <Button variant="destructive" onClick={() => void attempt(api("chat.discard", { chat }))}>
                Throw it away
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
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
      className="hidden w-1.5 shrink-0 cursor-col-resize touch-none rounded min-[760px]:block"
      onPointerDown={(e: PointerEvent<HTMLDivElement>) => e.currentTarget.setPointerCapture(e.pointerId)}
      onPointerMove={(e: PointerEvent<HTMLDivElement>) => {
        // Measured from where the chat starts, with the pointer mid-divider.
        const left = e.currentTarget.previousElementSibling!.getBoundingClientRect().left;
        if (e.currentTarget.hasPointerCapture(e.pointerId)) resize(e.currentTarget, e.clientX - left - 3);
      }}
      onKeyDown={(e: KeyboardEvent<HTMLDivElement>) => {
        const step = { ArrowLeft: -24, ArrowRight: 24 }[e.key];
        if (step) resize(e.currentTarget, width() + step);
      }}
    />
  );
}
