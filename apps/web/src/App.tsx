import { X } from "lucide-react";
import { lazy, Suspense, useEffect } from "react";
import { Home } from "./Home.tsx";
import { Setup } from "./Setup.tsx";
import { refreshProjects, refreshSetup, useApp } from "./store.ts";

const loadBuilder = () => import("./Builder.tsx");
const Builder = lazy(() => loadBuilder().then((m) => ({ default: m.Builder })));

export function App() {
  const current = useApp((s) => s.current);

  useEffect(() => {
    void refreshProjects();
    void refreshSetup();
    // Home paints first; the builder is fetched while the user is still reading it.
    const idle = requestIdleCallback(loadBuilder);
    return () => cancelIdleCallback(idle);
  }, []);

  return (
    <>
      {current ? (
        <Suspense>
          <Builder key={current} />
        </Suspense>
      ) : (
        <Home />
      )}
      <Setup />
      <Messages />
    </>
  );
}

function Messages() {
  const notice = useApp((s) => s.notice);
  const online = useApp((s) => s.online);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => useApp.setState({ notice: null }), 8_000);
    return () => clearTimeout(timer);
  }, [notice]);

  return (
    <div role="status" className="pointer-events-none fixed inset-x-0 bottom-6 z-10 flex justify-center">
      {(notice || !online) && (
        <div className="pointer-events-auto flex items-center gap-3 rounded-lg bg-ink py-2 pr-2 pl-4 text-ground shadow-lg">
          <span className="py-1">{notice ?? "Reconnecting…"}</span>
          {notice && (
            <button
              type="button"
              aria-label="Dismiss"
              className="rounded p-1.5 hover:opacity-70"
              onClick={() => useApp.setState({ notice: null })}
            >
              <X size={16} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
