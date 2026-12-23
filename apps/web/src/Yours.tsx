import { api, attempt } from "./api.ts";
import { Parts } from "./Parts.tsx";
import { refreshParts, useApp } from "./store.ts";

/** The promise of the product, kept where people can check it: what exists, where it lives, who holds it. */
export function Yours() {
  const project = useApp((s) => s.open!.project);
  const parts = useApp((s) => s.parts);
  const used = parts && (parts.parts.length > 0 || parts.problem);
  return (
    <div
      id="yours"
      popover="auto"
      className="menu max-h-[calc(100vh-72px)] w-96 max-w-[calc(100vw-16px)] overflow-y-auto p-4"
      onToggle={(e) => {
        if (e.newState === "open") void refreshParts(project.id);
      }}
    >
      <h2 className="mb-3 text-base font-semibold">Everything here is yours</h2>
      <dl className="space-y-4 leading-relaxed">
        <div>
          <dt className="font-medium">Your app</dt>
          <dd className="text-muted">
            <span className="selectable block break-all">{project.path}</span>
            <button type="button" className="btn btn-line mt-2 text-ink" onClick={() => void attempt(api.projects.reveal.mutate({ id: project.id }))}>
              Show the folder
            </button>
          </dd>
        </div>
        <div>
          <dt className="font-medium">Your data</dt>
          <dd className="text-muted">Kept on this computer for now. Sharing it through your own Cloudflare account is coming.</dd>
        </div>
        {used && (
          <div>
            <dt className="mb-1 font-medium">What your app uses online</dt>
            <dd>
              <Parts view={parts} />
            </dd>
          </div>
        )}
        <div>
          <dt className="font-medium">Your website</dt>
          <dd className="text-muted">Not online yet. Publishing to your own Cloudflare account is coming.</dd>
        </div>
      </dl>
    </div>
  );
}
