import type { Version } from "@hewr/contracts";
import { useState } from "react";
import { api, attempt } from "./api.ts";
import { ago } from "./Home.tsx";
import { useApp } from "./store.ts";

export function Versions() {
  const id = useApp((s) => s.current!);
  const running = useApp((s) => s.open!.running);
  const [versions, setVersions] = useState<readonly Version[] | null>(null);

  const restore = async (sha: string) => {
    document.getElementById("versions")?.hidePopover();
    await attempt(api("versions.restore", { id, sha }));
  };

  return (
    <div
      id="versions"
      popover="auto"
      className="menu w-96 max-w-[calc(100vw-16px)]"
      onToggle={async (e) => {
        if (e.newState === "open") setVersions((await attempt(api("versions.list", { id }))) ?? []);
      }}
    >
      <div className="px-4 pt-3 pb-2">
        <h2 className="text-base font-semibold">Versions</h2>
        <p className="text-muted">Going back never deletes anything, so you can always return.</p>
      </div>
      <ol className="max-h-[60vh] overflow-y-auto p-1">
        {versions?.map((version, index) => (
          <li key={version.sha} className="flex items-center gap-3 rounded-lg px-3 py-2 hover:bg-ground">
            <span className="min-w-0 flex-1">
              <span className="block truncate">{version.label}</span>
              <span className="block text-xs text-muted">{ago(version.at)}</span>
            </span>
            {index === 0 ? (
              <span className="px-2 text-muted">Now</span>
            ) : (
              <button type="button" className="btn btn-line h-7 px-2" disabled={running} aria-label={`Go back to ${version.label}`} onClick={() => restore(version.sha)}>
                Go back
              </button>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}
