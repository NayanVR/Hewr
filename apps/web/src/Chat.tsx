import { type About, type ChatItem, PROVIDERS } from "@hewr/contracts";
import { Check, ChevronRight, CircleSlash, Loader, X } from "lucide-react";
import Markdown from "markdown-to-jsx";
import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { VList, type VListHandle } from "virtua";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { api, attempt } from "./api.ts";
import { AskForm, isAnswer } from "./Ask.tsx";
import { Needs } from "./Needs.tsx";
import { isRunning, loadOlder, useApp } from "./store.ts";

type Of<K extends ChatItem["kind"]> = Extract<ChatItem, { kind: K }>;
type Row = Exclude<ChatItem, { kind: "step" }> | { id: number; kind: "steps"; steps: Of<"step">[] };
export type Send = (text: string, about?: About | null) => Promise<boolean>;

/** Runs of steps read as one line. Untouched rows keep their identity, so they do not re-render. */
function toRows(items: readonly ChatItem[]): Row[] {
  const rows: Row[] = [];
  for (const item of items) {
    const last = rows.at(-1);
    if (item.kind !== "step") {
      if (item.kind !== "text" || item.text) rows.push(item);
    } else if (last?.kind === "steps") last.steps.push(item);
    else rows.push({ id: item.id, kind: "steps", steps: [item] });
  }
  return rows;
}

export function Chat({ onSend }: { onSend: Send }) {
  const items = useApp((s) => s.open!.items);
  const running = useApp(isRunning);
  const more = useApp((s) => s.open!.more);
  const rows = useMemo(() => toRows(items), [items]);
  const list = useRef<VListHandle>(null);
  const atEnd = useRef(true);
  const loading = useRef(false);
  const [prepending, setPrepending] = useState(false);

  const undone = useMemo(() => new Set(items.flatMap((i) => (i.kind === "restored" && i.undid ? [i.undid] : []))), [items]);
  const lastAsked = items.findLast((i) => i.kind === "user");
  const last = rows.at(-1);
  const lastNeeds = rows.findLast((row) => row.kind === "needs");
  const parts = useApp((s) => s.parts); // A card grows when its state is known.
  // Between steps there is nothing on screen that moves; say that work is still going on.
  const quiet = running && !(last?.kind === "steps" && last.steps.at(-1)?.state === "running");

  useLayoutEffect(() => {
    if (atEnd.current) list.current?.scrollToIndex(rows.length, { align: "end" });
  }, [rows, quiet, parts]);

  const onScroll = async (offset: number) => {
    const { scrollSize = 0, viewportSize = 0 } = list.current ?? {};
    atEnd.current = offset + viewportSize >= scrollSize - 48;
    if (offset > 200 || !more || loading.current) return;
    loading.current = true;
    setPrepending(true);
    await loadOlder();
    requestAnimationFrame(() => {
      setPrepending(false);
      loading.current = false;
    });
  };

  return (
    <VList ref={list} shift={prepending} onScroll={onScroll} className="flex-1" role="log" aria-label="Conversation">
      {rows.map((row) => (
        <div key={row.id} className="px-4 pb-5 first:pt-1">
          {row.kind === "steps" ? (
            <Steps steps={row.steps} />
          ) : row.kind === "version" ? (
            <Version item={row} undone={undone.has(row.sha)} running={running} />
          ) : row.kind === "needs" ? (
            <Needs item={row} latest={row === lastNeeds} />
          ) : row.kind === "ask" ? (
            <AskForm
              item={row}
              reply={items.some((i) => i.kind === "user" && i.id > row.id && isAnswer(i, row)) ? "answered" : lastAsked && lastAsked.id > row.id ? "passed" : null}
              running={running}
              onSend={onSend}
            />
          ) : row.kind === "problem" ? (
            <Problem item={row} retry={row === last && lastAsked && !running ? () => onSend(lastAsked.text) : undefined} />
          ) : (
            <Message item={row} />
          )}
        </div>
      ))}
      {quiet && (
        <p key="quiet" className="working px-4 pb-5 font-medium text-app">
          Thinking…
        </p>
      )}
    </VList>
  );
}

const Message = memo(function Message({ item }: { item: Of<"user"> | Of<"text"> | Of<"restored"> }) {
  if (item.kind === "restored") return <p className="text-muted-foreground">{item.undid ? "Undid" : "The whole app went back to"} “{item.label}”.</p>;
  if (item.kind === "text") {
    return (
      <div className="prose-chat selectable">
        <Markdown options={{ disableParsingRawHTML: true, forceBlock: true, overrides: { a: { props: { target: "_blank", rel: "noreferrer" } } } }}>
          {item.text}
        </Markdown>
      </div>
    );
  }
  return (
    <div className="ml-8 w-fit max-w-full justify-self-end rounded-2xl rounded-br-md bg-secondary px-3.5 py-2 leading-relaxed">
      {item.about && <p className="mb-1 truncate text-xs text-muted-foreground">{item.about}</p>}
      <p className="selectable break-words whitespace-pre-wrap">{item.text}</p>
    </div>
  );
});

const ICON = {
  running: <Loader size={14} className="animate-spin" />,
  done: <Check size={14} />,
  failed: <X size={14} />,
  stopped: <CircleSlash size={14} />,
};

function Steps({ steps }: { steps: Of<"step">[] }) {
  const [open, setOpen] = useState(false);
  const active = steps.findLast((s) => s.state === "running");
  return (
    <div className="text-muted-foreground">
      <button type="button" className="flex max-w-full items-center gap-1.5 rounded text-left hover:text-foreground" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight size={14} className={`shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
        <span className={`truncate ${active ? "working font-medium text-app" : ""}`}>
          {active ? `${active.label}…` : steps.length === 1 ? steps[0]!.label : `${steps.length} steps`}
        </span>
      </button>
      {open && (
        <ul className="mt-1.5 ml-5 space-y-1">
          {steps.map((step) => (
            <Step key={step.id} step={step} />
          ))}
        </ul>
      )}
    </div>
  );
}

/** The raw output exists for the curious. It is fetched when opened, never before. */
const Step = memo(function Step({ step }: { step: Of<"step"> }) {
  const [detail, setDetail] = useState<string | null>(null);
  const toggle = async () => {
    if (detail !== null) return setDetail(null);
    const chat = useApp.getState().open?.chat;
    if (chat) setDetail((await attempt(api("chat.detail", { chat, itemId: step.id }))) || "Nothing more to show.");
  };
  return (
    <li>
      <button type="button" className="flex items-center gap-1.5 rounded text-left hover:text-foreground" aria-expanded={detail !== null} onClick={toggle}>
        {ICON[step.state]}
        {step.label}
      </button>
      {detail !== null && (
        <pre className="selectable mt-1 max-h-48 overflow-auto rounded-lg bg-muted p-2.5 text-xs whitespace-pre-wrap">{detail}</pre>
      )}
    </li>
  );
});

function Version({ item, undone, running }: { item: Of<"version">; undone: boolean; running: boolean }) {
  const [busy, setBusy] = useState(false);
  const chat = useApp((s) => s.open!.chat);
  const undo = async () => {
    if (!chat) return;
    setBusy(true);
    await attempt(api("versions.undo", { chat, sha: item.sha }));
    setBusy(false);
  };
  return (
    <div className="flex items-center gap-2 text-muted-foreground">
      <Check size={14} />
      <span className={undone ? "line-through" : ""}>Added to your app</span>
      {!undone && (
        <Button variant="ghost" size="sm" className="text-foreground" disabled={busy || running} onClick={undo}>
          Undo
        </Button>
      )}
    </div>
  );
}

const time = new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });

function Problem({ item, retry }: { item: Of<"problem">; retry: (() => void) | undefined }) {
  const setup = useApp((s) => s.setup);
  const chat = useApp((s) => s.open!.chat);
  if (item.code === "stopped") return <p className="text-muted-foreground">Stopped.</p>;
  const { name, plan } = PROVIDERS[item.provider ?? "claude"];
  // Another tool that could take over. It is told what was said so far.
  const other = item.provider && item.code !== "failed" ? setup?.providers.find(({ id, state, models }) => id !== item.provider && state === "ready" && models[0]) : undefined;
  return (
    <Alert className="rounded-xl px-3.5 py-3">
      <AlertDescription className="leading-relaxed text-foreground">
      <p>
        {item.code === "limit"
          ? `You’ve used up your ${plan} plan for now.${item.resetsAt ? ` It’s available again ${time.format(item.resetsAt)}.` : ""} Your app is safe.`
          : item.code === "signed-out"
            ? `${name} needs you to sign in again.`
            : "Something went wrong, and this wasn’t finished. Your app is safe."}
      </p>
      {item.code === "failed" && item.text && (
        <details className="mt-1 text-muted-foreground">
          <summary>Details</summary>
          <pre className="selectable mt-1 max-h-40 overflow-auto text-xs whitespace-pre-wrap">{item.text}</pre>
        </details>
      )}
      <div className="mt-2 flex gap-2 empty:hidden">
        {item.code === "signed-out" && (
          <Button
            variant="outline"
            onClick={() => {
              const providers = setup?.providers.map((p) => (p.id === item.provider ? { ...p, state: "signed-out" as const } : p));
              useApp.setState({ setupOpen: true, setup: setup && { ...setup, providers: providers! } });
            }}
          >
            Sign in
          </Button>
        )}
        {retry && chat && other && (
          <Button variant="outline" onClick={async () => (await attempt(api("chat.update", { chat, model: other.models[0]!.id }).then(() => true))) && retry()}>
            Carry on with {PROVIDERS[other.id].name}
          </Button>
        )}
        {retry && (
          <Button variant="outline" onClick={retry}>
            Try again
          </Button>
        )}
      </div>
      </AlertDescription>
    </Alert>
  );
}
