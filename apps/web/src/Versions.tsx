import type { Version } from "@hewr/contracts";
import { useEffect, useState } from "react";
import { PageTitle } from "@/components/page.tsx";
import { Button } from "@/components/ui/button";
import { api, attempt } from "./api.ts";
import { ago } from "./Home.tsx";
import { isRunning, useApp } from "./store.ts";

export function Versions() {
  const id = useApp((s) => s.current!);
  const running = useApp(isRunning);
  const working = useApp((s) => s.open!.chats.filter((c) => c.running).length);
  const [versions, setVersions] = useState<readonly Version[] | null>(null);

  // Any chat that finishes may have added one.
  useEffect(() => void attempt(api("versions.list", { id })).then((all) => all && setVersions(all)), [id, working]);

  const restore = async (sha: string) => {
    const chat = useApp.getState().open?.chat;
    // Back to the app, where the change can be seen.
    useApp.setState({ page: "build" });
    if (chat) await attempt(api("versions.restore", { chat, sha }));
  };

  return (
    <>
      <PageTitle title="Versions">Going back changes the whole app, for every chat. Nothing is deleted, so you can always return.</PageTitle>
      <ol className="mt-8">
        {versions?.map((version, index) => (
          <li key={version.sha} className="group relative flex items-center gap-4 pb-6 last:pb-0">
            {/* A line through time, from now to the beginning. */}
            <span aria-hidden className="absolute top-3 left-[5px] h-full w-px bg-border group-last:hidden" />
            <span aria-hidden className={`relative size-[11px] shrink-0 rounded-full border-2 ${index === 0 ? "border-app bg-app" : "border-input bg-background"}`} />
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium">{version.label}</span>
              <span className="block text-xs text-muted-foreground">{ago(version.at)}</span>
            </span>
            {index === 0 ? (
              <span className="px-2.5 text-muted-foreground">Now</span>
            ) : (
              <Button variant="outline" size="sm" disabled={running} aria-label={`Go back to ${version.label}`} onClick={() => restore(version.sha)}>
                Go back
              </Button>
            )}
          </li>
        ))}
      </ol>
    </>
  );
}
