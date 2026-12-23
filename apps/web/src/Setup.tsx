import { useEffect, useRef, useState } from "react";
import { api, attempt } from "./api.ts";
import { isReady, refreshSetup, useApp } from "./store.ts";

/** Gets Claude onto the computer and signed in, without a terminal. Shows only the next thing to do. */
export function Setup() {
  const open = useApp((s) => s.setupOpen);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (open) dialog.current?.showModal();
    else dialog.current?.close();
  }, [open]);
  return (
    <dialog
      ref={dialog}
      aria-labelledby="setup-title"
      className="m-auto w-[min(440px,calc(100vw-32px))] rounded-2xl border border-edge bg-sheet p-6 text-ink shadow-xl backdrop:bg-black/30"
      onClose={() => useApp.setState({ setupOpen: false })}
      onClick={(e) => e.target === e.currentTarget && e.currentTarget.close()}
    >
      {open && <Steps />}
    </dialog>
  );
}

function Steps() {
  const setup = useApp((s) => s.setup);
  const close = () => useApp.setState({ setupOpen: false });

  if (!setup) return <Panel title="Checking your computer…" />;
  if (setup.claude === "missing") return <Install />;
  if (setup.claude === "signed-out") return <SignIn />;
  if (!setup.git) return <Git />;
  return (
    <Panel title="You’re ready to build">
      <p>
        {setup.via === "api-key"
          ? "Hewr is using your Anthropic API key. Anthropic bills you for what you use."
          : "Hewr is using your own Claude plan. There are no credits to buy, and your plan’s normal limits apply."}
      </p>
      <div className="mt-5 flex justify-end">
        <button type="button" className="btn btn-main" onClick={close}>
          Done
        </button>
      </div>
      {setup.via === "api-key" ? <RemoveKey /> : <KeyForm />}
    </Panel>
  );
}

function Panel({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <>
      <h2 id="setup-title" className="mb-2 text-lg font-semibold">
        {title}
      </h2>
      <div className="leading-relaxed text-muted">{children}</div>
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
      <button
        type="button"
        className="btn btn-main mt-5"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          const setup = await attempt(api("setup.install", undefined));
          if (setup) useApp.setState({ setup });
          setBusy(false);
        }}
      >
        {busy ? "Installing Claude…" : "Install Claude"}
      </button>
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
        <button
          type="button"
          className={`btn ${waiting ? "btn-line" : "btn-main"}`}
          onClick={async () => setWaiting((await attempt(api("setup.login", undefined))) ?? null)}
        >
          {waiting ? "Start again" : "Sign in to Claude"}
        </button>
        {waiting?.url && (
          <a href={waiting.url} target="_blank" rel="noreferrer" className="text-accent underline">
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
        <button
          type="button"
          className={`btn ${asked ? "btn-line" : "btn-main"}`}
          onClick={() => {
            setAsked(true);
            void attempt(api("setup.installGit", undefined));
          }}
        >
          Install Git
        </button>
        {asked && (
          <button type="button" className="btn btn-main" onClick={refreshSetup}>
            I’ve installed it
          </button>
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
      <summary className="w-fit rounded text-ink">Use an API key instead</summary>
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
        <label className="mb-1.5 block text-ink" htmlFor="api-key">
          Anthropic API key
        </label>
        <div className="flex gap-2">
          <input
            id="api-key"
            type="password"
            autoComplete="off"
            aria-describedby="api-key-help"
            aria-invalid={bad}
            className="selectable h-8 min-w-0 flex-1 rounded-md border border-control bg-sheet px-2.5 text-ink"
            value={key}
            onChange={(e) => {
              setKey(e.target.value);
              setBad(false);
            }}
          />
          <button type="submit" className="btn btn-line text-ink" disabled={!key.trim()}>
            Use key
          </button>
        </div>
        <p id="api-key-help" className={`mt-1.5 text-xs ${bad ? "text-bad" : ""}`}>
          {bad ? "That isn’t an Anthropic key. They start with sk-ant-." : "Starts with sk-ant-. It stays on this computer."}
        </p>
      </form>
    </details>
  );
}

function RemoveKey() {
  return (
    <button
      type="button"
      className="btn mt-4 -ml-3"
      onClick={async () => {
        const setup = await attempt(api("setup.setApiKey", { key: null }));
        if (setup) useApp.setState({ setup });
      }}
    >
      Stop using this key
    </button>
  );
}
