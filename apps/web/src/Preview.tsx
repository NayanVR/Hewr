import type { Ref } from "react";
import { api, attempt } from "./api.ts";
import { Mark } from "./Mark.tsx";
import { useApp } from "./store.ts";

const WAIT = {
  idle: { cuts: 0, text: "Opening your app" },
  installing: { cuts: 0, text: "Getting everything your app needs" },
  starting: { cuts: 1, text: "Starting your app" },
} as const;

export function Preview({ ref, phone }: { ref: Ref<HTMLIFrameElement>; phone: boolean }) {
  const { phase, url, error } = useApp((s) => s.open!.preview);
  const id = useApp((s) => s.open!.project.id);

  if (phase === "ready" && url) {
    return (
      <div className={`flex min-h-0 flex-1 justify-center ${phone ? "bg-well p-4" : ""}`}>
        <iframe
          ref={ref}
          title="Your app"
          src={url}
          // Its own origin, so it cannot reach this window; the sandbox also stops it navigating us away.
          sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads"
          className={`h-full bg-white scheme-light ${phone ? "w-[390px] rounded-2xl border border-control" : "w-full"}`}
        />
      </div>
    );
  }

  if (phase === "failed") {
    return (
      <div className="m-auto max-w-sm p-6 leading-relaxed">
        <h2 className="mb-1 text-base font-semibold">The preview didn’t start</h2>
        <p className="text-muted">Your app and its files are safe. If this is the first time, check your internet connection.</p>
        <button type="button" className="btn btn-main mt-4" onClick={() => void attempt(api.preview.restart.mutate({ id }))}>
          Try again
        </button>
        {error && (
          <details className="mt-4 text-muted">
            <summary className="w-fit">Details</summary>
            <pre className="selectable mt-1 max-h-48 overflow-auto text-xs whitespace-pre-wrap">{error}</pre>
          </details>
        )}
      </div>
    );
  }

  const wait = WAIT[phase === "ready" ? "starting" : phase];
  return (
    <div role="status" className="m-auto flex flex-col items-center gap-5 p-6 text-muted">
      <Mark size={56} cuts={wait.cuts} />
      {wait.text}
    </div>
  );
}
