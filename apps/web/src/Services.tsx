import type { PartsView, Service } from "@hewr/contracts";
import { CircleCheck, CircleDashed } from "lucide-react";
import { type FormEvent, useState } from "react";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { api, attempt } from "./api.ts";
import { Doing, type Work } from "./Parts.tsx";
import { useApp } from "./store.ts";

type Where = "online" | "preview";
const STATE: Record<Service["online"], string> = {
  connected: "Connected",
  needed: "Not connected yet. Your app works without it until you do.",
  offline: "Put your app online first, then connect it.",
  unknown: "Couldn’t be checked",
};

/** Other companies' services the app works with. One card for each, whatever it is: what it does, how it stands, what to do next. */
export function Services({ view, work }: { view: PartsView; work: Work }) {
  const { id, doing, go } = work;
  const disconnect = (service: Service, where: Where) => go("services", "Disconnecting…", api("services.disconnect", { id, service: service.key, where }));
  return (
    <div className="space-y-3">
      <ul className="divide-y rounded-xl border">
        {view.services.map((service) => {
          const { key, label, about, cost, online, preview } = service;
          const Icon = online === "connected" ? CircleCheck : CircleDashed;
          return (
            <li key={key} className="flex items-start gap-3 p-3.5">
              <Icon size={16} aria-hidden className={`mt-0.5 shrink-0 ${online === "connected" ? "text-app" : "text-muted-foreground"}`} />
              <div className="min-w-0 flex-1 space-y-2">
                <div>
                  <h3 className="font-medium">{label}</h3>
                  {about && <p>{about}</p>}
                  <p className="text-muted-foreground">{STATE[online]}</p>
                  {cost && (
                    <p className="text-muted-foreground">
                      <span className="font-medium">Cost: </span>
                      {cost}
                    </p>
                  )}
                </div>
                {!doing && (online === "needed" || online === "connected") && (
                  <div className="flex flex-wrap gap-2">
                    <Connect service={service} where="online" id={id} button={online === "needed" ? `Connect ${label}…` : "Use another account…"} />
                    {online === "connected" && <Disconnect label={label} onConfirm={() => disconnect(service, "online")} />}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-x-2 border-t pt-2 text-muted-foreground">
                  <p className="min-w-0 flex-1">{preview ? "The preview uses its own keys, so what you try there is really sent." : "In the preview, nothing is really sent."}</p>
                  {!doing &&
                    (preview ? (
                      <Button variant="ghost" size="sm" onClick={() => disconnect(service, "preview")}>
                        Stop that
                      </Button>
                    ) : (
                      <Connect service={service} where="preview" id={id} button="Try it for real…" />
                    ))}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
      <Doing work={work} about="services" />
    </div>
  );
}

function Connect({ service, where, id, button }: { service: Service; where: Where; id: string; button: string }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const { label, keys, steps, known } = service;
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const values = Object.fromEntries(keys.map(({ name }) => [name, String(form.get(name)).trim()]));
    setBusy(true);
    setRefused(null);
    const next = await attempt(api("services.connect", { id, service: service.key, where, values }));
    setBusy(false);
    if (next?.problem) return setRefused(next.problem.text);
    if (!next) return;
    setOpen(false);
    if (useApp.getState().current === id) useApp.setState({ parts: next });
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        setOpen(next);
        setRefused(null);
      }}
    >
      <DialogTrigger render={<Button variant={where === "online" ? "outline" : "ghost"} size={where === "online" ? "default" : "sm"} />}>{button}</DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{where === "online" ? `Connect ${label}` : `Try ${label} in the preview`}</DialogTitle>
          <DialogDescription>
            {where === "online"
              ? "This goes straight into your own Cloudflare account, for your app only. Nobody can read it back there, and the AI never sees it."
              : "Use a test account if you have one: what you try is really sent, and may cost money. This is kept on this computer only, and the AI isn’t shown it."}
          </DialogDescription>
        </DialogHeader>
        {steps.length > 0 && (
          <ol className="list-decimal space-y-2 pl-5">
            {steps.map(({ text, link }) => (
              <li key={text}>
                {text}{" "}
                {link && (
                  <a className="underline underline-offset-4" href={link} target="_blank" rel="noreferrer">
                    Open the page
                  </a>
                )}
              </li>
            ))}
          </ol>
        )}
        {!known && <p className="text-muted-foreground">The AI wrote what this asks for, and Hewr hasn’t checked it. Get these only from {label}’s own website.</p>}
        <form onSubmit={submit}>
          <FieldGroup>
            {keys.map(({ name, label: title, help }) => (
              <Field key={name}>
                <FieldLabel htmlFor={name}>{title}</FieldLabel>
                <Input id={name} name={name} type="password" required maxLength={5_000} autoComplete="off" className="selectable" aria-describedby={help ? `${name}-help` : undefined} />
                {help && <FieldDescription id={`${name}-help`}>{help}</FieldDescription>}
              </Field>
            ))}
            {refused && <FieldError>{refused}</FieldError>}
            <Button type="submit" disabled={busy}>
              {busy ? "Checking…" : "Connect"}
            </Button>
          </FieldGroup>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const Disconnect = ({ label, onConfirm }: { label: string; onConfirm: () => void }) => (
  <AlertDialog>
    <AlertDialogTrigger render={<Button variant="ghost" />}>Disconnect…</AlertDialogTrigger>
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>Disconnect {label}?</AlertDialogTitle>
        <AlertDialogDescription>
          Your app online stops using it at once. Everything saved in your app stays. To connect it again you need its keys, because Hewr doesn’t keep them.
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel>Keep it</AlertDialogCancel>
        <AlertDialogAction variant="destructive" onClick={onConfirm}>
          Disconnect
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
);
