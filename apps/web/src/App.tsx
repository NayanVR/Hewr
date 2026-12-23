import { lazy, Suspense, useEffect } from "react";
import { toast } from "sonner";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Home } from "./Home.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { refreshProjects, refreshSetup, useApp, workingIn } from "./store.ts";

const loadBuilder = () => import("./Builder.tsx");
const Builder = lazy(() => loadBuilder().then((m) => ({ default: m.Builder })));
// Opened rarely, and everything in it is only needed there.
const Setup = lazy(() => import("./Setup.tsx").then((m) => ({ default: m.Setup })));

export function App() {
  const current = useApp((s) => s.current);
  const online = useApp((s) => s.online);
  // The open app reports for itself.
  const working = useApp((s) => s.projects?.some((p) => p.id !== s.current && workingIn(p) > 0) ?? false);

  useEffect(() => {
    void refreshProjects();
    void refreshSetup();
    // Home paints first; the builder is fetched while the user is still reading it.
    const idle = requestIdleCallback(loadBuilder);
    return () => cancelIdleCallback(idle);
  }, []);

  // ponytail: asks again while something is being built out of sight; stream the list if other computers ever change it.
  useEffect(() => {
    if (!working) return;
    const timer = setInterval(refreshProjects, 2_000);
    return () => clearInterval(timer);
  }, [working]);

  useEffect(() => {
    if (online) return;
    const id = toast.loading("Reconnecting…", { duration: Infinity });
    return () => void toast.dismiss(id);
  }, [online]);

  return (
    <TooltipProvider delay={400}>
      <div className="flex h-full">
        <Sidebar />
        <div className="flex min-w-0 flex-1 flex-col p-1.5 min-[1100px]:pl-0">
          {current ? (
            <Suspense>
              <Builder key={current} />
            </Suspense>
          ) : (
            <Home />
          )}
        </div>
      </div>
      <Suspense>
        <Setup />
      </Suspense>
      <Toaster position="bottom-center" />
    </TooltipProvider>
  );
}
