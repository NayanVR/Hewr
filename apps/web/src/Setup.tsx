import type { Settings, SetupStatus } from "@hewr/contracts";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { api, attempt } from "./api.ts";
import { Guidance } from "./Guidance.tsx";
import { isReady, refreshSetup, useApp } from "./store.ts";

/** Gets Claude onto the computer and signed in, without a terminal. Shows only the next thing to do; after that, Hewr's settings. */
export function Setup() {
  const open = useApp((s) => s.setupOpen);
  return (
    <Dialog open={open} onOpenChange={(setupOpen) => useApp.setState({ setupOpen })}>
      <DialogContent initialFocus={false} className="block max-h-[calc(100vh-64px)] overflow-y-auto rounded-2xl p-6 shadow-float sm:max-w-md">
        <Steps />
      </DialogContent>
    </Dialog>
  );
}

function Steps() {
  const setup = useApp((s) => s.setup);

  if (!setup) return <Panel title="Checking your computer…" />;
  if (setup.claude === "missing") return <Install />;
  if (setup.claude === "signed-out") return <SignIn />;
  if (!setup.git) return <Git />;
  return (
    <>
      <Panel title="Settings">
        <p>
          {setup.via === "api-key"
            ? "You’re ready to build. Hewr is using your Anthropic API key, and Anthropic bills you for what you use."
            : `You’re ready to build. Hewr is using your own Claude${planName(setup)} plan. There are no credits to buy, and your plan’s normal limits apply.`}
        </p>
      </Panel>
      <AllApps />
      <div className="leading-relaxed text-muted-foreground">{setup.via === "api-key" ? <RemoveKey /> : <KeyForm />}</div>
    </>
  );
}

const planName = ({ plan }: SetupStatus) => (plan ? ` ${plan[0]!.toUpperCase()}${plan.slice(1)}` : "");

function AllApps() {
  const [settings, setSettings] = useState<Settings | null>(null);
  useEffect(() => {
    void attempt(api("settings.get", undefined)).then((s) => s && setSettings(s));
  }, []);
  if (!settings) return null;
  return (
    <section className="mt-8">
      <h3 className="text-base font-semibold">For all your apps</h3>
      <p className="mb-4 text-muted-foreground">Saved as you go. Each app can have its own settings too, and those win.</p>
      <Guidance
        value={settings}
        unset="Let Claude decide"
        placeholder="Your business, the language to write in, the colours you like."
        onChange={(patch) => void attempt(api("settings.update", patch)).then((s) => s && setSettings(s))}
      />
    </section>
  );
}

function Panel({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <>
      <DialogTitle className="mb-2 pr-8 text-xl leading-tight font-semibold tracking-tight">{title}</DialogTitle>
      <div className="leading-relaxed text-muted-foreground">{children}</div>
    </>
  );
}

function Install() {
  const [busy, setBusy] = useState(false);
  return (
    <Panel title="Add Claude to this computer">
      <p>
        Claude does the building. You use your own Claude plan, so there are no credits to buy from us. This gets it from
        Anthropic and takes a minute or two.
      </p>
      <Button
        className="mt-5"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          const setup = await attempt(api("setup.install", undefined));
          if (setup) useApp.setState({ setup });
          setBusy(false);
        }}
      >
        {busy ? "Installing Claude…" : "Install Claude"}
      </Button>
    </Panel>
  );
}

function SignIn() {
  const [waiting, setWaiting] = useState<{ url: string | null } | null>(null);

  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(refreshSetup, 2_000);
    return () => clearInterval(timer);
  }, [waiting]);

  return (
    <Panel title={waiting ? "Finish in your browser" : "Sign in to Claude"}>
      <p>
        {waiting
          ? "Claude’s sign-in page is open in your browser. This window moves on by itself when you’re done."
          : "Your browser opens on Claude’s own page. Hewr never sees your password."}
      </p>
      <div className="mt-5 flex items-center gap-3">
        <Button
          variant={waiting ? "outline" : "default"}
          onClick={async () => setWaiting((await attempt(api("setup.login", undefined))) ?? null)}
        >
          {waiting ? "Start again" : "Sign in to Claude"}
        </Button>
        {waiting?.url && (
          <a href={waiting.url} target="_blank" rel="noreferrer" className="text-foreground underline underline-offset-3">
            Browser didn’t open?
          </a>
        )}
      </div>
      <KeyForm />
    </Panel>
  );
}

function Git() {
  const [asked, setAsked] = useState(false);
  return (
    <Panel title="One more thing: undo">
      <p>
        Hewr saves every version of your app with a free tool called Git, and it isn’t on this computer yet. Your
        computer’s own installer will guide you.
      </p>
      <div className="mt-5 flex gap-2">
        <Button
          variant={asked ? "outline" : "default"}
          onClick={() => {
            setAsked(true);
            void attempt(api("setup.installGit", undefined));
          }}
        >
          Install Git
        </Button>
        {asked && (
          <Button onClick={refreshSetup}>I’ve installed it</Button>
        )}
      </div>
    </Panel>
  );
}

function KeyForm() {
  const [key, setKey] = useState("");
  const [bad, setBad] = useState(false);
  return (
    <details className="mt-6">
      <summary className="text-foreground">Use an API key instead</summary>
      <form
        className="mt-3"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!key.trim().startsWith("sk-ant-")) {
            setBad(true);
            return;
          }
          const setup = await attempt(api("setup.setApiKey", { key: key.trim() }));
          if (setup) useApp.setState({ setup, setupOpen: !isReady(setup) });
        }}
      >
        <Field data-invalid={bad}>
          <FieldLabel htmlFor="api-key" className="text-foreground">
            Anthropic API key
          </FieldLabel>
          <div className="flex gap-2">
            <Input
              id="api-key"
              type="password"
              autoComplete="off"
              aria-describedby="api-key-help"
              aria-invalid={bad}
              className="selectable text-foreground"
              value={key}
              onChange={(e) => {
                setKey(e.target.value);
                setBad(false);
              }}
            />
            <Button type="submit" variant="outline" disabled={!key.trim()}>
              Use key
            </Button>
          </div>
          {bad ? (
            <FieldError id="api-key-help">That isn’t an Anthropic key. They start with sk-ant-.</FieldError>
          ) : (
            <FieldDescription id="api-key-help">Starts with sk-ant-. It stays on this computer.</FieldDescription>
          )}
        </Field>
      </form>
    </details>
  );
}

function RemoveKey() {
  return (
    <Button
      variant="outline"
      className="mt-4"
      onClick={async () => {
        const setup = await attempt(api("setup.setApiKey", { key: null }));
        if (setup) useApp.setState({ setup });
      }}
    >
      Stop using this key
    </Button>
  );
}
