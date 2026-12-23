import type { About, ChatItem } from "@hewr/contracts";
import { Check, ChevronRight, CircleSlash, Loader, X } from "lucide-react";
import Markdown from "markdown-to-jsx";
import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { VList, type VListHandle } from "virtua";
import { api, attempt } from "./api.ts";
import { loadOlder, useApp } from "./store.ts";

type Of<K extends ChatItem["kind"]> = Extract<ChatItem, { kind: K }>;
type Row = Exclude<ChatItem, { kind: "step" }> | { id: number; kind: "steps"; steps: Of<"step">[] };
type Send = (text: string, about?: About | null) => Promise<boolean>;

/** Runs of steps read as one line. Untouched rows keep their identity, so they do not re-render. */
function toRows(items: ChatItem[]): Row[] {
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
  const running = useApp((s) => s.open!.running);
  const more = useApp((s) => s.open!.more);
  const rows = useMemo(() => toRows(items), [items]);
  const list = useRef<VListHandle>(null);
  const atEnd = useRef(true);
  const loading = useRef(false);
  const [prepending, setPrepending] = useState(false);

  const saved = items.findLast((i) => i.kind === "version" || i.kind === "restored");
  const lastAsked = items.findLast((i) => i.kind === "user");
  const last = rows.at(-1);
  // Between steps there is nothing on screen that moves; say that work is still going on.
  const quiet = running && !(last?.kind === "steps" && last.steps.at(-1)?.state === "running");

  useLayoutEffect(() => {
    if (atEnd.current) list.current?.scrollToIndex(rows.length, { align: "end" });
  }, [rows, quiet]);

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
        <div key={row.id} className="px-2 pb-4 first:pt-2">
          {row.kind === "steps" ? (
            <Steps steps={row.steps} />
          ) : row.kind === "version" ? (
            <Version item={row} latest={row === saved} running={running} />
          ) : row.kind === "problem" ? (
            <Problem item={row} retry={row === last && lastAsked && !running ? () => onSend(lastAsked.text) : undefined} />
          ) : (
            <Message item={row} />
          )}
        </div>
      ))}
      {quiet && (
        <p key="quiet" className="working px-2 pb-4 text-muted">
          Thinking…
        </p>
      )}
    </VList>
  );
}

const Message = memo(function Message({ item }: { item: Of<"user"> | Of<"text"> | Of<"restored"> }) {
  if (item.kind === "restored") return <p className="text-muted">Went back to “{item.label}”.</p>;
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
    <div className="ml-8 w-fit max-w-full justify-self-end rounded-xl bg-well px-3 py-2 leading-relaxed">
      {item.about && <p className="mb-1 truncate text-xs text-muted">{item.about}</p>}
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
    <div className="text-muted">
      <button type="button" className="flex max-w-full items-center gap-1.5 rounded text-left hover:text-ink" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight size={14} className={`shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
        <span className={`truncate ${active ? "working" : ""}`}>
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
    const id = useApp.getState().current;
    if (id) setDetail((await attempt(api.chat.detail.query({ id, itemId: step.id }))) || "Nothing more to show.");
  };
  return (
    <li>
      <button type="button" className="flex items-center gap-1.5 rounded text-left hover:text-ink" aria-expanded={detail !== null} onClick={toggle}>
        {ICON[step.state]}
        {step.label}
      </button>
      {detail !== null && (
        <pre className="selectable mt-1 max-h-48 overflow-auto rounded-md bg-well p-2 text-xs whitespace-pre-wrap">{detail}</pre>
      )}
    </li>
  );
});

function Version({ item, latest, running }: { item: Of<"version">; latest: boolean; running: boolean }) {
  const [busy, setBusy] = useState(false);
  const id = useApp((s) => s.current!);
  const act = async () => {
    setBusy(true);
    await attempt((latest ? api.versions.undo : api.versions.restore).mutate({ id, sha: item.sha }));
    setBusy(false);
  };
  return (
    <div className="flex items-center gap-2 text-muted">
      <Check size={14} />
      <span>Version saved</span>
      <button type="button" className="btn h-7 px-2 text-ink" disabled={busy || running} onClick={act}>
        {latest ? "Undo" : "Go back to this"}
      </button>
    </div>
  );
}

const time = new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });

function Problem({ item, retry }: { item: Of<"problem">; retry: (() => void) | undefined }) {
  if (item.code === "stopped") return <p className="text-muted">Stopped. Whatever was finished is kept.</p>;
  return (
    <div className="rounded-xl bg-bad-well px-3 py-2.5 leading-relaxed">
      <p>
        {item.code === "limit"
          ? `You’ve used up your Claude plan for now.${item.resetsAt ? ` It’s available again ${time.format(item.resetsAt)}.` : ""} Your app is safe.`
          : item.code === "signed-out"
            ? "Claude needs you to sign in again."
            : "Something went wrong, and this wasn’t finished. Your app is safe."}
      </p>
      {item.code === "failed" && item.text && (
        <details className="mt-1 text-muted">
          <summary className="w-fit">Details</summary>
          <pre className="selectable mt-1 max-h-40 overflow-auto text-xs whitespace-pre-wrap">{item.text}</pre>
        </details>
      )}
      <div className="mt-2 flex gap-2 empty:hidden">
        {item.code === "signed-out" && (
          <button
            type="button"
            className="btn btn-line"
            onClick={() => {
              const { setup } = useApp.getState();
              useApp.setState({ setupOpen: true, setup: setup && { ...setup, claude: "signed-out" } });
            }}
          >
            Sign in
          </button>
        )}
        {retry && (
          <button type="button" className="btn btn-line" onClick={retry}>
            Try again
          </button>
        )}
      </div>
    </div>
  );
}
