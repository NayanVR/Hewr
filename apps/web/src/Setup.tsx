import { PROVIDERS, type ProviderStatus, type Settings, type SetupStatus } from "@hewr/contracts";
import { Check } from "lucide-react";
import { useEffect, useState } from "react";
import { version } from "../../desktop/package.json";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { api, attempt } from "./api.ts";
import { Guidance } from "./Guidance.tsx";
import { isReady, refreshSetup, useApp } from "./store.ts";

/** Gets an AI tool onto the computer and signed in, without a terminal. After that, Hewr's settings. */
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
  const ready = setup.providers.some(({ state }) => state === "ready");
  if (ready && !setup.git) return <Git />;
  return (
    <>
      <Panel title={ready ? "Settings" : "Who should build your apps?"}>
        <p>
          {ready
            ? "You’re ready to build. There are no credits to buy from us, and your plan’s normal limits apply."
            : "Pick one you already have. It works on your own plan, so there are no credits to buy from us. You can add the other later."}
        </p>
      </Panel>
      <ul className="mt-5 divide-y rounded-xl border">
        {setup.providers.map((provider) => (
          <ProviderRow key={provider.id} provider={provider} main={!ready && provider === furthest(setup.providers)} />
        ))}
      </ul>
      {ready && <AllApps />}
      <p className="selectable mt-8 text-muted-foreground">Hewr {version}</p>
    </>
  );
}

const ORDER = ["missing", "signed-out", "unguarded", "ready"] as const;
/** The one with the least left to do, so that the window has one obvious button. None while all are equal. */
function furthest(providers: readonly ProviderStatus[]) {
  const best = Math.max(...providers.map(({ state }) => ORDER.indexOf(state)));
  const [first, ...rest] = providers.filter(({ state }) => ORDER.indexOf(state) === best);
  return rest.length ? undefined : first;
}

/** One AI tool: how it stands, and the next thing to do about it. */
function ProviderRow({ provider, main }: { provider: ProviderStatus; main: boolean }) {
  const { id, state, via } = provider;
  const { name, plan } = PROVIDERS[id];
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState<{ url: string | null } | null>(null);
  const signingIn = waiting !== null && state === "signed-out";

  useEffect(() => {
    if (!signingIn) return;
    const timer = setInterval(refreshSetup, 2_000);
    return () => clearInterval(timer);
  }, [signingIn]);

  const change = async (call: Promise<SetupStatus>) => {
    setBusy(true);
    const setup = await attempt(call);
    if (setup) useApp.setState({ setup });
    setBusy(false);
  };
  const kind = provider.plan ? ` ${provider.plan[0]!.toUpperCase()}${provider.plan.slice(1)}` : "";
  const text = {
    missing: busy ? "Getting it. This takes a minute or two." : `For people with a ${plan} plan. Not on this computer yet.`,
    "signed-out": signingIn
      ? "Finish on the page in your browser. This moves on by itself."
      : `Your browser opens on ${name}’s own page. Hewr never sees your password.`,
    unguarded: busy
      ? "Waiting for Windows. Choose Yes when it asks."
      : `Last step: Windows asks once if ${name} may set up a safe area. It stops ${name} from changing anything outside your apps.`,
    ready: via === "api-key" ? "Ready, with your API key. You’re billed for what you use." : `Ready, on your ${plan}${kind} plan.`,
  }[state];
  const button = {
    missing: { label: busy ? "Installing…" : "Install", go: () => void change(api("setup.install", { provider: id })) },
    "signed-out": { label: signingIn ? "Start again" : "Sign in", go: async () => setWaiting((await attempt(api("setup.login", { provider: id }))) ?? null) },
    unguarded: { label: busy ? "Waiting…" : "Allow", go: () => void change(api("setup.guard", { provider: id })) },
    ready: null,
  }[state];

  return (
    <li className="p-3.5 leading-relaxed">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="font-medium">{name}</h3>
          <p role="status" className="text-muted-foreground">
            {text}
          </p>
          {signingIn && waiting.url && (
            <a href={waiting.url} target="_blank" rel="noreferrer" className="underline underline-offset-3">
              Browser didn’t open?
            </a>
          )}
        </div>
        {button ? (
          <Button variant={main && !signingIn ? "default" : "outline"} aria-label={`${button.label} ${name}`} disabled={busy} onClick={button.go}>
            {button.label}
          </Button>
        ) : (
          <Check size={16} aria-hidden className="mt-1 shrink-0" />
        )}
      </div>
      {id === "claude" && state !== "missing" && (via === "api-key" ? <RemoveKey /> : <KeyForm />)}
    </li>
  );
}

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
        unset="Decide for me"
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
    <details className="mt-2">
      <summary className="text-muted-foreground">Use an API key instead</summary>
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
