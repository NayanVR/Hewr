import { X } from "lucide-react";
import type { Ref } from "react";
import { Button } from "@/components/ui/button";
import { api, attempt } from "./api.ts";
import { Mark } from "./Mark.tsx";
import { useApp } from "./store.ts";

const WAIT = {
  idle: { cuts: 0, text: "Opening your app" },
  installing: { cuts: 0, text: "Getting everything your app needs" },
  starting: { cuts: 1, text: "Starting your app" },
} as const;

/** What the app wanted to send. In the preview it is shown here instead, so people see that it works and nobody gets a message. */
export function NotSent() {
  const shown = useApp((s) => s.open?.shown);
  if (!shown?.length) return null;
  return (
    <div role="status" className="flex items-start gap-3 border-t py-2 pr-2 pl-4">
      <div className="min-w-0 flex-1 py-1">
        <p className="font-medium">Not really sent, because this is the preview</p>
        <ul className="text-muted-foreground">
          {shown.map(({ label, to, text }, index) => (
            <li key={index} className="line-clamp-2 break-words">
              {[label, to && `to ${to}`].filter(Boolean).join(" ")}
              {text && `: ${text}`}
            </li>
          ))}
        </ul>
      </div>
      <Button variant="ghost" size="icon" aria-label="Hide this" onClick={() => useApp.setState((s) => (s.open ? { open: { ...s.open, shown: [] } } : s))}>
        <X />
      </Button>
    </div>
  );
}

export function Preview({ ref, phone }: { ref: Ref<HTMLIFrameElement>; phone: boolean }) {
  const { phase, url, error } = useApp((s) => s.open!.preview);
  const id = useApp((s) => s.open!.project.id);

  if (phase === "ready" && url) {
    return (
      <div className={`flex min-h-0 flex-1 justify-center ${phone ? "bg-muted p-4" : ""}`}>
        <iframe
          ref={ref}
          title="Your app"
          src={url}
          // Its own origin, so it cannot reach this window; the sandbox also stops it navigating us away.
          sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads"
          className={`h-full bg-white scheme-light ${phone ? "w-[390px] rounded-2xl border border-input" : "w-full"}`}
        />
      </div>
    );
  }

  if (phase === "failed") {
    return (
      <div className="m-auto max-w-sm p-6 leading-relaxed">
        <h2 className="mb-1 text-lg font-semibold tracking-tight">The preview didn’t start</h2>
        <p className="text-muted-foreground">Your app and its files are safe. If this is the first time, check your internet connection.</p>
        <Button className="mt-4" onClick={() => void attempt(api("preview.restart", { id }))}>
          Try again
        </Button>
        {error && (
          <details className="mt-4 text-muted-foreground">
            <summary>Details</summary>
            <pre className="selectable mt-1 max-h-48 overflow-auto text-xs whitespace-pre-wrap">{error}</pre>
          </details>
        )}
      </div>
    );
  }

  const wait = WAIT[phase === "ready" ? "starting" : phase];
  return (
    <div role="status" className="m-auto flex flex-col items-center gap-6 p-6 font-medium">
      <span className="text-app">
        <Mark size={56} cuts={wait.cuts} />
      </span>
      <span className="working">{wait.text}</span>
    </div>
  );
}
